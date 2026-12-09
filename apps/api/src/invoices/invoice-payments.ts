/**
 * Hygiene C1b (SA-065 recipe): the invoice payment write bodies, moved verbatim out of invoices.service.ts
 * (size ratchet). Each keeps its name and its delegate on InvoicesService, so callers and spies are unchanged.
 * The only rewrites, proven by scripts/verbatim-move-check.mjs: `this.x` -> `deps.x` for a field and
 * `this.m(` -> `deps.svc.m(` for a call back through the service.
 */
import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import {
  assertEditFits,
  assertVoidRowLocked,
  assertPaymentFits,
  flagUnconfirmedOverReserved,
} from "./confirmed-basis";
import { statusFromPayments } from "./invoice-status";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { givenPaidInstant, settledInstantOf } from "../common/paid-instant";
import { resolveEditedPaymentDates } from "./payment-edit-dates";
import { roundMoney } from "@routeflow/pricing";
import { CONFIRMED_PAYMENT, sumConfirmed } from "./payment-predicates";
import { assertOrderReviewed } from "../orders/offline/order-review-gate";
import { CheckStatus, InvoiceStatus } from "@prisma/client";
import { CHECK_TRANSITIONS } from "../common/check-transitions";
import { withPaymentEditRef, type RefCtx } from "./payment-edit-ref";
import {
  RecordInvoicePaymentDto,
  type RecordPaymentOpts,
  SetCheckStatusDto,
  UpdatePaymentDto,
} from "./dto/create-invoice.dto";
import { nextTailPosition } from "./invoice-line-position";
import { NSF_FEE_DESCRIPTION_PREFIX } from "../sales-agents/commission-math";
import { InvoiceItemSystemKind } from "./nsf-line";
import { counterPay, type CounterPayOpts, type TillUser } from "./counter-payment-guard";
import { roundMoneyOrNull } from "./standalone-payment-writer";
import { withAfterCommit } from "../common/after-commit";
import * as payAudit from "./payment-audit"; // W-1503 H-2: payment.* audit rows and the void date
import { assertReopenKeepsRunAdvance } from "./payment-reopen-guard";
import { resolveCheckEdit, resolveCheckFields } from "./payment-check-fields";
import { assertStaffPaymentMethod } from "./payment-method-rules";
import { assertPayable } from "./invoice-send-guard";
import * as checkBounce from "./check-bounce"; // W-1473 C3
import type { PrismaService } from "../prisma/prisma.service";
import type { RouteFlowGateway } from "../gateways/routeflow.gateway";
import type { CommissionEngineService } from "../sales-agents/commission-engine.service";
import type { InvoicesService } from "./invoices.service";
import { assertNotWrittenOff, writtenOffLocked, type WriteOffGrowAck } from "./written-off-rule";
import { gateWriteOffGrow, growWriteOffInTx } from "./written-off-grow";

/** The service's collaborators the moved bodies read, plus the service itself for calls back through it. */
export interface InvoicePaymentsDeps {
  prisma: PrismaService;
  gateway: RouteFlowGateway;
  commissionEngine: CommissionEngineService;
  svc: InvoicesService;
}

export async function writeInvoicePayment(
  deps: InvoicePaymentsDeps,
  id: string,
  dto: RecordInvoicePaymentDto,
  opts?: RecordPaymentOpts & CounterPayOpts,
) {
  const tz = await tenantTimeZone(deps.prisma); // SA-495a: the tenant's due day, once per call
  assertStaffPaymentMethod(dto.method, "record"); // W-1474 R3
  // Refuse a null tenant BEFORE the transaction opens (D3): a PAY number never comes from the shared row.
  const { tenantId, tenantShort } = deps.svc.requirePaymentTenant();
  const till = await counterPay.scope(deps.prisma, id); // SA-750r3: always (the closed-date check runs even when the lock is held)
  return withAfterCommit(deps.prisma, async (tx, after) => {
    await opts?.claim?.(tx); // SA-824: the key claim is the FIRST statement (throws, unwritten, when held)
    // SA-750r3: a counter sale's shared close lock first (the tender/pickup hold it already), then the invoice row
    await counterPay.lock(tx, till, opts?.tillLockHeld);
    await tx.$executeRaw`SELECT id FROM "Invoice" WHERE id = ${id} FOR UPDATE`;

    const inv = await tx.invoice.findUnique({
      where: { id },
      // PR-2 (N4): every non-VOID row, so remainingCapacity() counts DRAFT (closes a double-book gap);
      // recomputeStatus below still reads CONFIRMED-only via sumConfirmed (F03/R1). @routeflow/pricing exports
      // no Prisma "not void" filter (see remainingCapacity's docstring), so this inline form is the correct one.
      // scan-ok: draft-payment-not-void — see comment above.
      include: { payments: { where: { status: { not: "VOID" } } } },
    });
    if (!inv) throw new NotFoundException("Invoice not found");
    assertPayable(inv.status); // B1396: DRAFT, VOID, WRITTEN_OFF (the one refusal)
    if (inv.orderId) await assertOrderReviewed(tx, inv.orderId); // SA-1124 PR-1b: staff money waits for the price review

    const total = Number(inv.total);
    const alreadyPaid = sumConfirmed(inv.payments);
    const paymentStatus = dto.status ?? "PAID";
    const amount = roundMoney(dto.amount); // #2293: ONE rounded value — guard, write, status
    // Row 2299 (SA-858): EVERY capacity-consuming write is checked, a DRAFT on capacity; W-769: PAID on CONFIRMED money.
    const existing = inv.payments;
    const status = paymentStatus;
    assertPaymentFits({ total, existing, amount, status, realMoney: "CONFIRMED_BASIS" });

    const paidAt = await counterPay.assertDatedOk(
      tx,
      till,
      inv.orderId,
      { ...dto, paidAt: givenPaidInstant(dto.paidAt, tz) },
      paymentStatus,
      opts?.paymentGroupId,
    );

    // Auto-generate payment number — use tenantId as the counter row key so
    // each tenant has its own independent sequence. Include a short tenant hash
    // in the payment number to avoid global @unique collisions across tenants.
    const counter = await tx.paymentCounter.upsert({
      where: { id: tenantId },
      update: { next: { increment: 1 } },
      // `tenantId` explicitly: the tx proxy injects it for a wrapped tx, but a
      // caller-supplied raw client would leave the counter row tenant-less.
      create: { id: tenantId, next: 2, tenantId },
    });
    const paymentNumber = `PAY-${tenantShort}-${String(counter.next - 1).padStart(4, "0")}`;

    const createdPayment = await tx.invoicePayment.create({
      data: {
        invoiceId: id,
        amount,
        method: dto.method,
        ...resolveCheckFields(dto), // W-1474 R2: reference + check columns
        notes: dto.notes,
        paidAt,
        // Never clamped: a post-dated check settles in the future.
        settledAt: settledInstantOf(dto.settledAt, tz),
        bankCharges: roundMoneyOrNull(dto.bankCharges),
        status: paymentStatus as any,
        paymentNumber,
        checkStatus: dto.method === "CHECK" ? CheckStatus.RECORDED : null,
        paymentGroupId: opts?.paymentGroupId,
      },
    });

    // W-769: the unconfirmed rows this real money displaced are flagged (one audit row)
    if (paymentStatus === "PAID")
      await flagUnconfirmedOverReserved(tx, { id, tenantId, total }, createdPayment.id);
    const newPaid = paymentStatus === "PAID" ? alreadyPaid + amount : alreadyPaid;
    const newStatus =
      paymentStatus === "PAID"
        ? statusFromPayments(newPaid, total, inv.dueDate, inv.status, tz, "NOT_PAID")
        : inv.status;

    const paid = await tx.invoice.update({
      where: { id },
      data: { status: newStatus, paidAt: newStatus === InvoiceStatus.PAID ? new Date() : null },
      include: {
        customer: { select: { id: true, businessName: true } },
        items: true,
        payments: { orderBy: { createdAt: "desc" } },
      },
    });
    after.defer(deps.gateway).emitInvoiceUpdated(deps.prisma.getTenantId(), {
      invoiceId: paid.id,
      invoiceNumber: paid.invoiceNumber,
      customerId: paid.customerId,
      status: newStatus,
      total: Number(paid.total),
    });
    await deps.commissionEngine.syncInvoiceCommissionSafe(id, tx);
    const recorded = { ...paid, createdPaymentId: createdPayment.id };
    await opts?.inTx?.(tx, recorded); // SA-824: the key's settle, in this transaction
    return recorded;
  });
}

export async function updatePayment(
  deps: InvoicePaymentsDeps,
  invoiceId: string,
  paymentId: string,
  dto: UpdatePaymentDto,
  opts: RefCtx,
) {
  const tz = await tenantTimeZone(deps.prisma); // SA-495a: the tenant's due day, once per call
  assertStaffPaymentMethod(dto.method, "edit"); // W-1474 R3
  const till = await counterPay.voidScope(deps.prisma, invoiceId, opts.user); // SA-750r3 + W-870
  const ids = { invoiceId, paymentId }; // row 752 (SA-843): the payment-ref lock on the NEW key, then the tx
  return withPaymentEditRef(deps.prisma, ids, dto, opts, async (tx, after, edit) => {
    // PR-2 (B1, m3): row-lock the invoice before reading its payments, like recordPayment, so two
    // concurrent edits cannot jointly overshoot the total. SA-750r3: a counter sale's shared close lock comes first.
    await counterPay.lock(tx, till);
    await tx.$executeRaw`SELECT id FROM "Invoice" WHERE id = ${invoiceId} FOR UPDATE`;
    const inv = await tx.invoice.findUnique({
      where: { id: invoiceId },
      include: { payments: true },
    });
    if (!inv) throw new NotFoundException("Invoice not found");
    if (inv.status === InvoiceStatus.VOID)
      throw new BadRequestException("Cannot edit payment on voided invoice");
    assertNotWrittenOff(inv.status, "payment-edit", inv.invoiceNumber); // W-1797: both ways, amount and method alike

    const payment = inv.payments.find((p) => p.id === paymentId);
    if (!payment) throw new NotFoundException("Payment not found");
    // B1618 Addendum 3: the check details are resolved ONCE, before any 409, so CHECK_REFERENCE_MISMATCH and an
    // impossible check date answer first; the VOID lock compares, and a non-VOID write writes, exactly this.
    const checkEdit = resolveCheckEdit(dto, payment);
    const dated = await resolveEditedPaymentDates(tx, dto, payment, tz);
    await counterPay.assertEditDated(tx, till, inv.orderId, payment, dated.datedDto); // per-row closed window, then till-CASH before the close

    // F03/R5/T-B81: read the STORED method, not just the incoming dto — the same
    // guard deletePayment (:4653) and voidPayment (:4941) already have. Neither
    // sibling lets a CREDIT_NOTE/ADVANCE payment unwind any way but its dedicated
    // reversal path; updatePayment had no equivalent, so a PATCH with an
    // unrelated method (e.g. "CASH") silently rewrote the row with no balance
    // compensation, permanently orphaning the credit note's amountUsed / the
    // advance wallet's debit.
    if (
      ((payment.method as any) === "CREDIT_NOTE" || (payment.method as any) === "ADVANCE") &&
      dto.method !== payment.method
    ) {
      throw new ConflictException(
        `This payment is an applied ${
          payment.method === "CREDIT_NOTE" ? "credit note" : "advance"
        }. Void it and use the dedicated action instead so the source balance stays correct.`,
      );
    }

    const newPaymentStatus = dto.status ?? payment.status ?? "PAID";
    const amount = roundMoney(dto.amount); // #2293: ONE rounded value — guard, status, write

    // F03/R1: only a CONFIRMED (PAID) row funds the recomputed status — VOID and DRAFT both
    // contribute $0, mirroring recordPayment (:4415). Counting a DRAFT here let an operator flip
    // an invoice to PAID (and stamp paidAt) off money nobody confirmed — either by editing an
    // unconfirmed payment or by un-confirming a real one — while sumConfirmed still reported the
    // full balance due: exactly the B11 damage class CONFIRMED_PAYMENT removes. The
    // remaining-balance guard below deliberately stays on the full amount so a DRAFT still cannot
    // be parked above the invoice total.
    const effectiveAmount = newPaymentStatus === "PAID" ? amount : 0;

    // F03/R1: the recomputed status still funds only off CONFIRMED (PAID) payments — an
    // unconfirmed DRAFT "other" payment must not inflate the status any more than a VOID one.
    const otherPayments = inv.payments.filter((p) => p.id !== paymentId);
    const othersTotal = sumConfirmed(otherPayments);
    const total = Number(inv.total);
    // PR-2 (B1): an unconfirmed edit stays on CAPACITY (a DRAFT "other" reserves it, #3645). W-769 (SA-922 answer 2): a PAID
    // edit, a confirm (DRAFT → PAID) and a reopen (VOID → PAID) are real money on CONFIRMED money, through the ONE policy
    // (SA-862 rule 4: a confirm / reopen that confirmed money already covers is 409 UNCONFIRMED_PAYMENT_SUPERSEDED).
    const confirming = payment.status !== "PAID";
    assertEditFits({
      total,
      others: otherPayments,
      amount,
      status: newPaymentStatus,
      confirming,
      checkStatus: payment.checkStatus, // W-1473 C6: a bounced check is final (409 PAYMENT_BOUNCED_FINAL)
    });
    assertVoidRowLocked(payment, dto, dated, checkEdit); // B1618: after C6, before M2 and any write
    // W-1503 H-3 M2: after C6, before any write. A void that reversed the stop's advance is final.
    if (payment.status === "VOID" && newPaymentStatus !== "VOID")
      await assertReopenKeepsRunAdvance(tx, inv.orderId);

    const guard = await edit.check(tx, payment, inv.customerId); // a NEW dedupe identity only
    // B1618 (Addendum 2): a stored VOID row writes only its notes (and the status on a reopen); every locked column keeps
    // its stored value, so a same-day resend never re-stamps a stored instant.
    const written = payAudit.withVoidStamp(
      payment.status,
      payment.status === "VOID"
        ? { notes: dto.notes, status: newPaymentStatus }
        : {
            amount,
            method: dto.method,
            ...checkEdit, // W-1474 R2: a check number moves with the reference
            notes: dto.notes,
            ...(dated.movedPaidAt && { paidAt: dated.movedPaidAt }),
            ...(dated.keptSettledAt !== undefined && { settledAt: dated.keptSettledAt }),
            ...(dto.bankCharges !== undefined && {
              bankCharges: roundMoneyOrNull(dto.bankCharges),
            }),
            status: newPaymentStatus,
          },
    );
    await tx.invoicePayment.update({ where: { id: paymentId }, data: written });
    await payAudit.auditPaymentEdit(tx, deps.prisma.getTenantId(), opts.user, payment, written);
    await guard?.recorded(tx, [paymentId], invoiceId);
    if (newPaymentStatus === "PAID") await flagUnconfirmedOverReserved(tx, inv, paymentId); // W-769: what this confirm displaced

    const newPaid = othersTotal + effectiveAmount;
    const newStatus = statusFromPayments(newPaid, total, inv.dueDate, inv.status, tz, "NOT_PAID");
    const updated = await tx.invoice.update({
      where: { id: invoiceId },
      data: {
        status: newStatus,
        // W-769: an invoice that stays PAID keeps the stamp it earned (voiding a displaced DRAFT must not re-date it).
        paidAt:
          newStatus === InvoiceStatus.PAID
            ? (inv.status === InvoiceStatus.PAID && inv.paidAt) || new Date()
            : null,
      },
      include: {
        customer: { select: { id: true, businessName: true } },
        items: true,
        payments: { orderBy: { createdAt: "desc" } },
      },
    });
    after.defer(deps.gateway).emitInvoiceUpdated(deps.prisma.getTenantId(), {
      invoiceId: updated.id,
      invoiceNumber: updated.invoiceNumber,
      customerId: updated.customerId,
      status: newStatus,
      total: Number(updated.total),
    });
    await deps.commissionEngine.syncInvoiceCommissionSafe(invoiceId, tx);
    return updated;
  });
}

/**
 * W-1503 H-3 (owner Q4a, NEW-6): staff Delete is a void. The row stays VOID, dated and audited (STAFF_VOID), through
 * the one void writer, which also returns an advance's money and reverses the run advance; the receipt image is kept.
 * An already-VOID row (a bounce, a prior void) is left untouched and the call succeeds.
 */
export async function deletePayment(
  deps: InvoicePaymentsDeps,
  invoiceId: string,
  paymentId: string,
  user: TillUser,
  ack?: WriteOffGrowAck,
) {
  const tz = await tenantTimeZone(deps.prisma); // SA-495a: the tenant's due day, once per call
  const till = await counterPay.voidScope(deps.prisma, invoiceId, user); // SA-750r3 + W-870
  return withAfterCommit(deps.prisma, async (tx, after) => {
    // PR-2: the Invoice FOR UPDATE lock before the payment row; SA-750r3: the counter close lock first.
    await counterPay.lock(tx, till);
    await tx.$executeRaw`SELECT id FROM "Invoice" WHERE id = ${invoiceId} FOR UPDATE`;
    const inv = await tx.invoice.findUnique({
      where: { id: invoiceId },
      include: { payments: true },
    });
    if (!inv) throw new NotFoundException("Invoice not found");
    if (inv.status === InvoiceStatus.VOID)
      throw new BadRequestException("Cannot delete payment on voided invoice");
    const payment = inv.payments.find((p) => p.id === paymentId);
    if (!payment) throw new NotFoundException("Payment not found");
    await counterPay.assertOpen(tx, till, payment);
    // scan-ok: draft-payment-not-void — a same-row already-VOID no-op, never a sibling sum/capacity check.
    if (payment.status !== "VOID")
      await deps.svc.voidPaymentInTx(
        tx,
        after,
        invoiceId,
        paymentId,
        tz,
        payAudit.staffVoid(user),
        "payment-delete",
        ack,
      );
    return tx.invoice.findUnique({
      where: { id: invoiceId },
      include: {
        customer: { select: { id: true, businessName: true } },
        items: true,
        payments: { orderBy: { createdAt: "desc" } },
      },
    });
  });
}

/**
 * Advance a CHECK payment through its lifecycle.
 *
 * DEPOSITED / CLEARED are bookkeeping-only: the payment stays PAID and no
 * balance changes. BOUNCED (NSF) is modeled on voidPayment(): the payment
 * flips to PaymentStatus VOID so every existing non-VOID paid-sum /
 * status:PAID aggregation (P&L, AR aging, cash flow, statements) excludes it
 * automatically — then the invoice status is recomputed, re-opening the
 * balance. When an NSF fee is given, the customer genuinely owes it: a
 * non-taxable ad-hoc InvoiceItem line is appended AND the STORED
 * Invoice.subtotal/total are bumped by roundMoney(fee) in the same
 * transaction (all balance readers use the stored total).
 */
export async function setCheckStatus(
  deps: InvoicePaymentsDeps,
  invoiceId: string,
  paymentId: string,
  dto: SetCheckStatusDto,
  by: TillUser,
) {
  const tz = await tenantTimeZone(deps.prisma); // SA-495a: the tenant's due day, once per call
  const till = await counterPay.voidScope(deps.prisma, invoiceId, by, dto.status === "BOUNCED"); // SA-750r3 + W-870
  // W-1473 C3: a bounce plans its check's kept credit and its uses under the customer lock (null otherwise).
  const args = { paymentId, by, status: dto.status };
  return checkBounce.runCheckStatusTx(deps.prisma, args, async (tx, after, bounce) => {
    // PR-2: same Invoice FOR UPDATE lock, taken BEFORE touching the payment row and in the same order as the
    // other payment writers. SA-750r3: a BOUNCED counter payment takes the shared close lock first.
    if (bounce) await checkBounce.lockCheckBounceInTx(tx, bounce);
    else await counterPay.lock(tx, till);
    await tx.$executeRaw`SELECT id FROM "Invoice" WHERE id = ${invoiceId} FOR UPDATE`;
    const payment = await tx.invoicePayment.findFirst({
      where: { id: paymentId, invoiceId },
    });
    if (!payment) throw new NotFoundException("Payment not found");
    await counterPay.assertOpen(tx, till, payment);
    if (payment.method !== "CHECK")
      throw new BadRequestException("Check status can only be set on CHECK payments");
    if (payment.status === "VOID")
      throw new BadRequestException("Payment is voided — its check status can no longer change");

    const current: CheckStatus = payment.checkStatus ?? "RECORDED";
    if (!CHECK_TRANSITIONS[current].includes(dto.status)) {
      throw new BadRequestException(`Cannot move check from ${current} to ${dto.status}`);
    }

    const now = new Date();
    // clearedAt is the CHECK-lifecycle audit mark — when the transition happened —
    // so it may default to the clock. settledAt is operator-supplied truth about
    // the bank and must NEVER be inferred from when someone clicked: cash-basis
    // reporting windows on `settledAt ?? paidAt`, so stamping it here would move a
    // historical payment into the current period and restate a closed one. Absent
    // an explicit date the column stays as it is (NULL rows keep falling back to
    // paidAt); an explicit date is authoritative and drives both fields.
    const explicitSettledAt = settledInstantOf(dto.settledAt, tz); // SA-943: tenant-local day

    // SA ruling C: RECORDED -> DEPOSITED / CLEARED takes no close lock (accepted): it changes the CHECK grouping of a fresh
    // fold, never cash and never a stored close.
    if (dto.status === "DEPOSITED" || dto.status === "CLEARED") {
      await tx.invoicePayment.update({
        where: { id: paymentId },
        data: {
          checkStatus: dto.status,
          ...(dto.status === "DEPOSITED"
            ? { depositedAt: now }
            : {
                clearedAt: explicitSettledAt ?? now,
                ...(explicitSettledAt ? { settledAt: explicitSettledAt } : {}),
              }),
        },
      });
      const invoice = await tx.invoice.findFirst({
        where: { id: invoiceId },
        select: { invoiceNumber: true, customerId: true, status: true, total: true },
      });
      if (!invoice) throw new NotFoundException("Invoice not found");
      after.defer(deps.gateway).emitInvoiceUpdated(deps.prisma.getTenantId(), {
        invoiceId,
        invoiceNumber: invoice.invoiceNumber,
        customerId: invoice.customerId,
        status: invoice.status,
        total: Number(invoice.total),
      });
      return { success: true, checkStatus: dto.status };
    }

    // ── BOUNCED (NSF) — mirror voidPayment()'s recompute exactly ──────────
    const fee = roundMoney(dto.nsfFeeAmount ?? 0);
    // W-1797 box 1 (a): on a WRITTEN_OFF invoice the bounce goes only with the staff's acknowledgement, and the returned
    // money joins the write-off in this transaction. A bank fee is refused there under every answer (box 5).
    const onInvoice = await tx.invoice.findUnique({
      where: { id: invoiceId },
      select: {
        id: true,
        tenantId: true,
        invoiceNumber: true,
        status: true,
        total: true,
        taxAmount: true,
        payments: { select: { id: true, amount: true, status: true } },
      },
    });
    const { grow } = onInvoice
      ? await gateWriteOffGrow(tx, onInvoice, payment, "bounce", dto)
      : { grow: false };
    if (onInvoice?.status === InvoiceStatus.WRITTEN_OFF && fee > 0)
      throw writtenOffLocked("bounce-fee", onInvoice.invoiceNumber);
    // Compare-and-swap guard against a concurrent double-bounce: two
    // overlapping requests both read the payment as PAID above, but only the
    // first flips it to VOID. The loser's updateMany matches 0 rows (the row
    // is now VOID) and we abort BEFORE billing the NSF fee / bumping the
    // stored total a second time. The `findFirst` guard alone is not enough —
    // it reads a stale snapshot under READ COMMITTED.
    // scan-ok: draft-payment-not-void — a single-row (id-scoped) CAS guard,
    // never a sibling sum/capacity check.
    const bounced = await tx.invoicePayment.updateMany({
      where: { id: paymentId, status: { not: "VOID" as any } },
      data: {
        checkStatus: "BOUNCED",
        bouncedAt: now,
        nsfFeeAmount: fee,
        status: "VOID" as any,
      },
    });
    if (bounced.count === 0) {
      throw new BadRequestException("Payment is voided — its check status can no longer change");
    }
    await payAudit.auditPaymentBounce(tx, deps.prisma.getTenantId(), by, payment, now, fee);
    if (grow) await growWriteOffInTx({ prisma: deps.prisma }, tx, invoiceId, by.sub ?? null);

    // F03/R1: CONFIRMED (PAID) payments only.
    const invoice = await tx.invoice.findUnique({
      where: { id: invoiceId },
      include: { payments: { where: CONFIRMED_PAYMENT } },
    });
    if (!invoice) throw new NotFoundException("Invoice not found");

    let newSubtotal = Number(invoice.subtotal);
    let newTotal = Number(invoice.total);
    if (fee > 0) {
      await tx.invoiceItem.create({
        data: {
          invoiceId,
          position: await nextTailPosition(tx, invoiceId), // W-1187: appended LAST (max + 1)
          description: `${NSF_FEE_DESCRIPTION_PREFIX}${
            payment.paymentNumber
              ? ` ${payment.paymentNumber}`
              : payment.reference
                ? ` ${payment.reference}`
                : ""
          }`,
          qty: 1,
          unitPrice: fee,
          discount: 0,
          taxRate: 0,
          subtotal: fee,
          // #2169 (SA-395): the ONE writer of systemKind. Every consumer that needs to know
          // "is this the NSF fee line" reads it via the shared predicate (invoices/nsf-line.ts),
          // never by re-matching the description prefix above.
          systemKind: InvoiceItemSystemKind.NSF_FEE,
        },
      });
      newSubtotal = roundMoney(newSubtotal + fee);
      newTotal = roundMoney(newTotal + fee);
    }

    const totalPaid = sumConfirmed(invoice.payments.filter((p) => p.id !== paymentId));
    const newStatus = statusFromPayments(
      totalPaid,
      newTotal,
      invoice.dueDate,
      invoice.status,
      tz,
      "NOT_PAID",
    );
    await tx.invoice.update({
      where: { id: invoiceId },
      data: {
        status: newStatus,
        paidAt: newStatus === InvoiceStatus.PAID ? invoice.paidAt : null,
        ...(fee > 0 ? { subtotal: newSubtotal, total: newTotal } : {}),
      },
    });
    // Sales agents & commissions: BOUNCED flips the payment to VOID, which
    // drops the collection ratio — sync releases less (or no) payable. The
    // DEPOSITED/CLEARED branches above change no balances, so no hook there.
    await deps.commissionEngine.syncInvoiceCommissionSafe(invoiceId, tx);

    after.defer(deps.gateway).emitInvoiceUpdated(deps.prisma.getTenantId(), {
      invoiceId,
      invoiceNumber: invoice.invoiceNumber,
      customerId: invoice.customerId,
      status: newStatus,
      total: newTotal,
    });
    const voidDeps = { voidPaymentInTx: deps.svc.voidPaymentInTx.bind(deps.svc) };
    const check = await checkBounce.bounceCheckInTx(voidDeps, tx, after, bounce, { by, now, tz });
    return { success: true, checkStatus: "BOUNCED" as CheckStatus, ...(check && { check }) };
  });
}
