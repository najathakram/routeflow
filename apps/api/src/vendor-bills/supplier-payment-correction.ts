import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { roundMoney, sumSignedMoney } from "@routeflow/pricing";
import type { AuditRef } from "@routeflow/types";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { assertRefsInTenant } from "../common/assert-refs-in-tenant";
import { collectedDayOf } from "../common/calendar-date";
import { keptPaidInstantOf } from "../common/paid-instant";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { assertStaffPaymentMethod } from "../invoices/payment-method-rules";
import type { PrismaService } from "../prisma/prisma.service";
import { isCashBillPayment, type BillPaymentLike } from "./bill-cash-guard";
import { lockBillRows, lockSupplierCredits } from "./bill-locks";
import type { CorrectBillPaymentDto } from "./dto/correct-bill-payment.dto";
import { lineReceivedQty } from "./line-received-qty";
import { auditBillEvent, auditSupplierCreditEvent, staffActor } from "./supplier-audit";

/**
 * W-3629: a payment on one supplier bill that was typed wrong is changed in place, or removed. A typing mistake never
 * becomes supplier credit. What the person typed is ALL the money that left: the bill takes what it still owes, the rest is
 * one credit with the supplier. Credit that is taken back and was already used is owed again on the bills that used it.
 */
type Tx = Prisma.TransactionClient;
const BILL = {
  payments: true,
  items: { select: { id: true, qty: true, qtyReceived: true, productId: true } },
} satisfies Prisma.VendorBillInclude;
type Bill = Prisma.VendorBillGetPayload<{ include: typeof BILL }>;

const sumOf = (rows: { amount: unknown }[]) => sumSignedMoney(rows.map((r) => Number(r.amount)));

/** The payment groups that are one payment over several bills. A supplier statement's rows are separate payments. */
export async function sharedPaymentGroups(
  db: { supplierStatementScan: { findMany(args: object): Promise<any[]> } },
  payments: { paymentGroupId?: string | null }[],
): Promise<Set<string>> {
  const groups = new Set(payments.flatMap((p) => p.paymentGroupId || []));
  if (groups.size === 0) return groups;
  const where = { appliedPaymentGroupId: { in: [...groups] } };
  const scans = await db.supplierStatementScan.findMany({
    where,
    select: { appliedPaymentGroupId: true },
  });
  for (const s of scans) groups.delete(s.appliedPaymentGroupId);
  return groups;
}

/** The credit an earlier correction of this payment made: only this bill's History names it. */
async function creditOf(tx: Tx, tenantId: string, billId: string, paymentId: string) {
  const rows = await tx.auditLog.findMany({
    where: {
      tenantId,
      entityType: "VendorBill",
      entityId: billId,
      action: "supplier-bill.payment-edited",
    },
    select: { meta: true },
  });
  const refs = rows
    .map((r) => (r.meta as { refs?: AuditRef[] } | null)?.refs ?? [])
    .filter((list) => list.some((r) => r.type === "BillPayment" && r.id === paymentId));
  const id = refs.flat().find((r) => r.type === "SupplierCredit")?.id;
  const credit = id
    ? await tx.supplierCredit.findUnique({
        where: { id },
        include: {
          applications: {
            include: { vendorBill: { select: { billNumber: true } } },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          },
        },
      })
    : null;
  return credit;
}

/** One cash payment and its bill; also the start of "Move to supplier credit". Call it under the bill's lock to write. */
export async function loadCashPayment(tx: Tx, billId: string, paymentId: string) {
  const bill = await tx.vendorBill.findUnique({ where: { id: billId }, include: BILL });
  if (!bill) throw new NotFoundException("Bill not found");
  const payment = bill.payments.find((p) => p.id === paymentId);
  if (!payment) throw new NotFoundException("Payment not found");
  if (!isCashBillPayment(payment))
    throw new ConflictException({
      code: API_ERROR_CODES.BILL_PAYMENT_NOT_CASH,
      message:
        "This payment is a draw of supplier credit. Voiding or deleting the bill hands it back to the credit.",
    });
  return { bill, payment };
}

async function load(tx: Tx, tenantId: string, billId: string, paymentId: string) {
  const { bill, payment } = await loadCashPayment(tx, billId, paymentId);
  if ((await sharedPaymentGroups(tx, [payment])).size)
    throw new ConflictException({
      code: API_ERROR_CODES.BILL_PAYMENT_IN_GROUP,
      message:
        "This is part of a payment recorded on the supplier's page, so it can't be changed on one bill. Move it to supplier credit to take it off this bill.",
    });
  return { bill, payment, credit: await creditOf(tx, tenantId, billId, paymentId) };
}

/** Where `amount` goes, and which bills hand credit back for it. The window shows this and the save writes it. */
function planOf({ bill, payment, credit }: Awaited<ReturnType<typeof load>>, amount?: number) {
  const held = roundMoney(Number(payment.amount));
  const inCredit = Number(credit?.amount ?? 0);
  const total = roundMoney(held + inCredit);
  const same = amount === undefined || amount === total;
  const others = sumOf(bill.payments.filter((p) => p.id !== payment.id));
  // A void bill owes nothing: it never takes more than it had.
  const room = bill.status === "VOID" ? held : Math.max(0, Number(bill.totalOwed) - others);
  const toBill = same ? held : roundMoney(Math.min(amount, room));
  const toCredit = same ? inCredit : roundMoney(amount - toBill);
  let short = roundMoney(inCredit - toCredit - Number(credit?.balance ?? 0));
  const backOn = (credit?.applications ?? []).flatMap((use) => {
    const back = roundMoney(Math.min(short, Number(use.amount)));
    if (back <= 0) return [];
    short = roundMoney(short - back);
    return [{ use, billId: use.vendorBillId, billNumber: use.vendorBill.billNumber, amount: back }];
  });
  // What is left of the credit: the window says this figure and the save stores it.
  const creditLeft = roundMoney(Number(credit?.balance ?? 0) + toCredit - inCredit + sumOf(backOn));
  const owes =
    bill.status === "VOID"
      ? null
      : roundMoney(Math.max(0, Number(bill.totalOwed) - others - toBill));
  return { total, same, toBill, toCredit, creditLeft, owes, backOn };
}

export async function billPaymentImpact(
  prisma: PrismaService,
  billId: string,
  paymentId: string,
  amount?: number,
) {
  return prisma.tenantTransaction(async (tx: Tx) => {
    const state = await load(tx, prisma.getTenantId() ?? "", billId, paymentId);
    const plan = planOf(state, amount && roundMoney(amount));
    const { total, toBill, toCredit, creditLeft, owes, backOn } = plan;
    const { method, paidAt, reference, notes } = state.payment;
    return {
      payment: { method, paidAt, reference, notes },
      total,
      toBill,
      toCredit,
      creditLeft,
      owes,
      backOn: backOn.map(({ use: _use, ...on }) => on),
      needsSupplier: toCredit > 0 && !state.credit && !state.bill.supplierId,
    };
  });
}

/** `dto` null removes the payment. */
export async function correctBillPayment(
  prisma: PrismaService,
  billId: string,
  paymentId: string,
  dto: CorrectBillPaymentDto | null,
  performedById?: string,
) {
  const tenantId = prisma.getTenantId() ?? "";
  const typed = dto ? dto.amount && roundMoney(dto.amount) : 0;
  if (dto && typed === 0)
    throw new BadRequestException({
      code: API_ERROR_CODES.SUPPLIER_PAYMENT_NOT_POSITIVE,
      message: "Payment amount must be greater than zero.",
    });
  const zone = await tenantTimeZone(prisma);
  await assertRefsInTenant(prisma, { supplierIds: [dto?.supplierId] });
  const actor = staffActor(performedById);

  return prisma.tenantTransaction(async (tx: Tx) => {
    // Bills first (sorted), then the credit, then read again: a second edit works from the first one's result.
    const before = await creditOf(tx, tenantId, billId, paymentId);
    const locked = new Set([billId, ...(before?.applications ?? []).map((u) => u.vendorBillId)]);
    await lockBillRows(tx, tenantId, locked);
    const link = await creditOf(tx, tenantId, billId, paymentId);
    await lockSupplierCredits(tx, tenantId, { creditIds: link ? [link.id] : [] });
    const state = await load(tx, tenantId, billId, paymentId);
    const { bill, payment } = state;
    const plan = planOf(state, typed);
    if (plan.backOn.some((on) => !locked.has(on.billId)))
      throw new ConflictException({
        code: API_ERROR_CODES.BILL_STATE_CHANGED,
        message:
          "This bill was just changed by someone else (received, reverted, voided, paid or edited) — reload it and try again.",
      });
    if (dto?.method && dto.method !== payment.method) assertStaffPaymentMethod(dto.method, "edit");

    const text = (value: string | null | undefined, stored: string | null) =>
      value === undefined ? stored : value?.trim() || null;
    const facts = {
      method: dto?.method ?? payment.method,
      paidAt: dto?.paidAt ? keptPaidInstantOf(dto.paidAt, payment.paidAt, zone) : payment.paidAt,
      reference: text(dto?.reference, payment.reference),
      notes: text(dto?.notes, payment.notes),
    };
    const was = {
      amount: plan.total,
      method: payment.method,
      paidAt: payment.paidAt.toISOString(),
      reference: payment.reference,
      notes: payment.notes,
    };
    const now = {
      ...facts,
      amount: plan.same ? plan.total : typed,
      paidAt: facts.paidAt.toISOString(),
    };
    const changed = (Object.keys(was) as (keyof typeof was)[]).filter((k) => was[k] !== now[k]);
    if (dto && changed.length === 0) return { bill };

    let supplierId = bill.supplierId;
    let credit = state.credit;
    if (plan.toCredit > 0 && !credit && !supplierId) {
      supplierId = dto?.supplierId ?? null;
      if (!supplierId)
        throw new ConflictException({
          code: API_ERROR_CODES.BILL_PAYMENT_NO_SUPPLIER,
          message: "This bill has no supplier. Choose the supplier that holds the rest as credit.",
        });
    }

    let balance = Number(credit?.balance ?? 0);
    for (const { use, amount: back, billNumber } of plan.backOn) {
      const left = roundMoney(Number(use.amount) - back);
      if (left > 0) await tx.billPayment.update({ where: { id: use.id }, data: { amount: left } });
      else await tx.billPayment.delete({ where: { id: use.id } });
      await auditSupplierCreditEvent(tx, {
        tenantId,
        action: "supplier-credit.refunded",
        creditId: use.supplierCreditId as string,
        actor,
        balanceBefore: balance,
        balanceAfter: (balance = roundMoney(balance + back)),
        refs: [
          { type: "VendorBill", id: use.vendorBillId, label: billNumber },
          { type: "BillPayment", id: use.id },
        ],
      });
    }
    // The credit is never deleted: made by mistake, it stays at 0.00 and the next correction finds it again.
    if (credit) {
      const { method, paidAt: receivedAt, reference, notes } = facts;
      await tx.supplierCredit.update({
        where: { id: credit.id },
        data: {
          amount: plan.toCredit,
          balance: plan.creditLeft,
          method,
          receivedAt,
          reference,
          notes,
        },
      });
    } else if (plan.toCredit > 0) {
      const { paidAt: receivedAt, ...rest } = facts;
      const data = { ...rest, receivedAt, amount: plan.toCredit, balance: plan.creditLeft };
      const made = await tx.supplierCredit.create({
        data: { ...data, supplierId: supplierId as string },
      });
      credit = { ...made, applications: [] };
    }
    if (plan.toBill > 0)
      await tx.billPayment.update({
        where: { id: payment.id },
        data: { ...facts, amount: plan.toBill },
      });
    else await tx.billPayment.delete({ where: { id: payment.id } });

    if (supplierId !== bill.supplierId)
      await tx.vendorBill.update({ where: { id: billId }, data: { supplierId } });
    const rows = bill.payments.flatMap((p) =>
      p.id !== payment.id ? p : plan.toBill > 0 ? { ...p, amount: plan.toBill } : [],
    );
    const updated = plan.same ? bill : await settleBill(tx, bill, rows);
    for (const id of new Set(plan.backOn.map((on) => on.billId))) {
      const other = await tx.vendorBill.findUniqueOrThrow({ where: { id }, include: BILL });
      await settleBill(tx, other, other.payments);
    }

    const pick = (from: object) =>
      Object.fromEntries(
        Object.entries(from)
          .filter(([k]) => !dto || changed.includes(k as never))
          // History names the day, as the page does
          .map(([k, v]) => [k, k === "paidAt" ? collectedDayOf(new Date(v), zone) : v]),
      );
    await auditBillEvent(tx, {
      tenantId,
      action: dto ? "supplier-bill.payment-edited" : "supplier-bill.payment-removed",
      bill,
      actor,
      before: bill,
      after: updated,
      details: { before: pick(was), after: dto ? pick(now) : {} },
      refs: [
        { type: "BillPayment", id: payment.id },
        ...(credit ? [{ type: "SupplierCredit", id: credit.id }] : []),
        ...plan.backOn.map((on) => ({ type: "VendorBill", id: on.billId, label: on.billNumber })),
      ],
    });
    return { bill: updated };
  });
}

/** Writes a bill whose payments changed: what is paid is the sum of its rows, and the status follows from it. */
export async function settleBill(
  tx: Tx,
  bill: Omit<Bill, "payments">,
  payments: (BillPaymentLike & { amount: unknown })[],
  include: Prisma.VendorBillInclude = BILL,
) {
  const totalPaid = sumOf(payments);
  const status = statusAfterPaymentRemoved(bill, totalPaid, payments) as Bill["status"];
  const owed = Number(bill.totalOwed) - 0.001;
  // "Mark paid" on an expense also paid the bill made from it: when that bill owes again, neither is paid.
  if (status !== "VOID" && Number(bill.totalPaid) >= owed && totalPaid < owed)
    await tx.expense.updateMany({
      where: { vendorBillId: bill.id, status: "PAID" },
      data: { status: "RECEIVED", paidAt: null },
    });
  return tx.vendorBill.update({ where: { id: bill.id }, data: { totalPaid, status }, include });
}

/** The status a bill takes once a payment leaves it: paid-ness is arithmetic, the rest is the receipt lifecycle. */
function statusAfterPaymentRemoved(
  bill: {
    status: string;
    totalOwed: unknown;
    receivedDate: Date | null;
    items: {
      qty: Prisma.Decimal;
      qtyReceived: Prisma.Decimal | null;
      productId: string | null;
    }[];
  },
  totalPaid: number,
  remaining: BillPaymentLike[],
): string {
  if (bill.status === "VOID") return "VOID";
  // A never-received bill whose cash is gone is a draft again (credit draws never moved a DRAFT).
  if (bill.receivedDate == null && !remaining.some((p) => isCashBillPayment(p))) return "DRAFT";
  if (totalPaid >= Number(bill.totalOwed) - 0.001 && totalPaid > 0.001) return "PAID";
  if (totalPaid > 0.001) return "PARTIAL";
  const fullyReceived = bill.items
    .filter((i) => i.productId)
    .every((i) => lineReceivedQty(bill, i).gte(new Prisma.Decimal(i.qty)));
  return fullyReceived ? "RECEIVED" : "PARTIAL";
}
