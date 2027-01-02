/**
 * Hygiene C1b (SA-065 recipe): the invoice payment write bodies, moved verbatim out of invoices.service.ts
 * (size ratchet). Each keeps its name and its delegate on InvoicesService, so callers and spies are unchanged.
 * The only rewrites, proven by scripts/verbatim-move-check.mjs: `this.x` -> `deps.x` for a field and
 * `this.m(` -> `deps.svc.m(` for a call back through the service.
 */
import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import type {
  PaymentVoidClientReason,
  PaymentVoidImpact,
  PaymentVoidUndoResult,
} from "@routeflow/types";
import {
  assertEditFits,
  assertVoidRowLocked,
  assertPaymentFits,
  flagUnconfirmedOverReserved,
} from "./confirmed-basis";
import type { CreditNotesService } from "../credit-notes/credit-notes.service";
import { statusFromPayments } from "./invoice-status";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { givenPaidInstant, settledInstantOf } from "../common/paid-instant";
import { resolveEditedPaymentDates } from "./payment-edit-dates";
import { keptDiscounts, roundMoney } from "@routeflow/pricing";
import { CONFIRMED_PAYMENT, CONFIRMED_STATUS, sumConfirmed } from "./payment-predicates";
import { assertOrderReviewed } from "../orders/offline/order-review-gate";
import { CheckStatus, InvoiceStatus } from "@prisma/client";
import { CHECK_TRANSITIONS } from "../common/check-transitions";
import { withPaymentEditRef, withStored, type RefCtx } from "./payment-edit-ref";
import {
  RecordInvoicePaymentDto,
  type RecordPaymentOpts,
  SetCheckStatusDto,
  UpdatePaymentDto,
} from "./dto/create-invoice.dto";
import { nextTailPosition } from "./invoice-line-position";
import { counterPay, type CounterPayOpts, type TillUser } from "./counter-payment-guard";
import { roundMoneyOrNull } from "./standalone-payment-writer";
import { createPaymentRowInTx, editPaymentRowInTx } from "./payment-row-writer";
import { withAfterCommit } from "../common/after-commit";
import { isPaidBackCharge } from "../common/invoiced-sales";
import { moveOrderlessCutInTx } from "./orderless-cut";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { retryOnTxConflict } from "../common/tx-retry";
import * as payAudit from "./payment-audit"; // W-1503 H-2: payment.* audit rows and the void date
import { assertReopenKeepsRunAdvance, receiptStillHoldsCredit } from "./payment-reopen-guard";
import { resolveCheckEdit, resolveCheckFields } from "./payment-check-fields";
import { assertStaffPaymentMethod } from "./payment-method-rules";
import { assertPayable } from "./invoice-send-guard";
import * as checkBounce from "./check-bounce"; // W-1473 C3
import {
  KEPT_CREDIT_TX_BUDGET_MS,
  keptCreditImpact,
  lockKeptCreditInTx,
  planKeptCredit,
  readKeptCreditFacts,
  readKeptCreditSet,
  undoKeptCreditInTx,
  customerOfPayment,
  withKeptCreditLock,
} from "./kept-credit-undo"; // W-1899
import { keptCreditDeps } from "./kept-credit-paid-out"; // W-3415
import type { NumberingService } from "../import/numbering.service";
import type { PrismaService } from "../prisma/prisma.service";
import type { RouteFlowGateway } from "../gateways/routeflow.gateway";
import type { CommissionEngineService } from "../sales-agents/commission-engine.service";
import type { InvoicesService } from "./invoices.service";
import { assertNotWrittenOff, type WriteOffGrowAck } from "./written-off-rule";
import { gateWriteOffGrow, growWriteOffInTx, GROW_INVOICE_SELECT } from "./written-off-grow";
import {
  assertFeeCustomerBillable,
  billNsfFeeInvoiceInTx,
  feeBillsSeparately,
  feePlanMissing,
  nsfFeeLineData,
  planNsfFeeInvoice,
} from "./nsf-fee-invoice";

/** The service's collaborators the moved bodies read, plus the service itself for calls back through it. */
export interface InvoicePaymentsDeps {
  prisma: PrismaService;
  gateway: RouteFlowGateway;
  commissionEngine: CommissionEngineService;
  numbering: NumberingService;
  creditNotes: CreditNotesService;
  svc: InvoicesService;
}

export async function writeInvoicePayment(
  deps: InvoicePaymentsDeps,
  id: string,
  dto: RecordInvoicePaymentDto,
  opts: RecordPaymentOpts & CounterPayOpts,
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
    // each tenant has its own independent sequence. The number is unique per
    // business (W-3329); its short tenant segment is only part of its look.
    const counter = await tx.paymentCounter.upsert({
      where: { id: tenantId },
      update: { next: { increment: 1 } },
      // `tenantId` explicitly: the tx proxy injects it for a wrapped tx, but a
      // caller-supplied raw client would leave the counter row tenant-less.
      create: { id: tenantId, next: 2, tenantId },
    });
    const paymentNumber = `PAY-${tenantShort}-${String(counter.next - 1).padStart(4, "0")}`;

    const createdPayment = await createPaymentRowInTx(
      tx,
      {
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
      opts.by,
      opts.laterPart,
      opts.lineGroupId,
    );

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
  const voided = await voidThroughOpener(deps, invoiceId, paymentId, dto, opts.user); // W-1899 D3
  if (voided) return voided;
  const till = await counterPay.voidScope(deps.prisma, invoiceId, opts.user); // SA-750r3 + W-870
  const ids = { invoiceId, paymentId }; // row 752 (SA-843): the payment-ref lock on the NEW key, then the tx
  return withPaymentEditRef(deps.prisma, ids, dto, opts, async (tx, after, edit) => {
    // PR-2 (B1, m3): row-lock the invoice before reading its payments, like recordPayment, so two
    // concurrent edits cannot jointly overshoot the total. SA-750r3: a counter sale's shared close lock comes first.
    await counterPay.lock(tx, till);
    await tx.$executeRaw`SELECT id FROM "Invoice" WHERE id = ${invoiceId} FOR UPDATE`;
    const inv = await tx.invoice.findUnique({
      where: { id: invoiceId },
      include: { payments: true, items: true, customer: { select: { isTaxExempt: true } } },
    });
    if (!inv) throw new NotFoundException("Invoice not found");
    if (inv.status === InvoiceStatus.VOID)
      throw new BadRequestException("Cannot edit payment on voided invoice");
    assertNotWrittenOff(inv.status, "payment-edit", inv.invoiceNumber); // W-1797: both ways, amount and method alike

    const payment = inv.payments.find((p) => p.id === paymentId);
    if (!payment) throw new NotFoundException("Payment not found");
    const full = withStored(dto, payment); // W-3635: under the lock
    // B1618 Addendum 3: the check details are resolved ONCE, before any 409, so CHECK_REFERENCE_MISMATCH and an
    // impossible check date answer first; the VOID lock compares, and a non-VOID write writes, exactly this.
    const checkEdit = resolveCheckEdit(full, payment);
    const dated = await resolveEditedPaymentDates(tx, full, payment, tz);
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
          payment.method === "CREDIT_NOTE" ? "credit memo" : "advance"
        }. Void it and use the dedicated action instead so the source balance stays correct.`,
      );
    }

    const newPaymentStatus = dto.status ?? payment.status ?? "PAID";
    const amount = roundMoney(full.amount); // #2293: ONE rounded value — guard, status, write
    // W-1929: voidThroughOpener read this row OUTSIDE the transaction. A void that reaches here on the LOCKED row is a
    // PATCH whose outside read saw VOID while a reopen committed: this branch would write VOID unstamped and skip the kept-credit
    // undo and the wallet return. Refuse before any write; the opener is the only door into VOID.
    // scan-ok: draft-payment-not-void — one row's own status (locked read -> requested), never a sibling sum.
    if (payment.status !== "VOID" && newPaymentStatus === "VOID")
      throw new ConflictException({
        code: API_ERROR_CODES.INVOICE_CHANGED_CONCURRENTLY,
        message: "This payment changed while you were editing it. Refresh the page and try again.",
      });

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
    const fits = {
      total,
      others: otherPayments,
      amount,
      status: newPaymentStatus,
      stored: payment, // W-1473 C6: a bounced check is final (409 PAYMENT_BOUNCED_FINAL)
      kept: keptDiscounts(inv.items ?? [], inv.customer ?? undefined), // W-3647
    };
    // W-3415: an edit can leave this invoice below a payment still to clear; when it clears, the rest becomes credit
    const clears = ["DRAFT", "PENDING"].includes(payment.status) && newPaymentStatus === "PAID";
    const spare = clears && isPaidBackCharge(inv) && amount <= Number(payment.amount);
    assertEditFits(spare ? { ...fits, total: total + amount } : fits);
    assertVoidRowLocked(payment, full, dated, checkEdit); // B1618: after C6, before M2 and any write
    // W-1503 H-3 M2: after C6, before any write. A void that reversed the stop's advance is final.
    if (payment.status === "VOID" && newPaymentStatus !== "VOID")
      await assertReopenKeepsRunAdvance(tx, inv.orderId, payment);
    await assertKeptCreditAmountOpen(tx, payment, amount, newPaymentStatus); // W-1899 D4

    const guard = await edit.check(tx, payment, inv.customerId); // a NEW dedupe identity only
    // B1618 (Addendum 2): a stored VOID row writes only its notes (and the status on a reopen); every locked column keeps
    // its stored value, so a same-day resend never re-stamps a stored instant.
    const written = payAudit.withVoidStamp(
      payment.status,
      payment.status === "VOID"
        ? { notes: dto.notes, status: newPaymentStatus }
        : {
            amount,
            method: full.method,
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
    await editPaymentRowInTx(tx, deps.prisma.getTenantId(), opts.user, payment, written);
    await guard?.recorded(tx, [paymentId], invoiceId);
    if (newPaymentStatus === "PAID") await flagUnconfirmedOverReserved(tx, inv, paymentId); // W-769: what this confirm displaced

    const newPaid = Math.min(othersTotal + effectiveAmount, spare ? total : Infinity);
    // W-3635: a save that moves no money leaves a PAID invoice Paid, also an older one paid above its total
    const moved =
      newPaymentStatus !== payment.status || amount !== roundMoney(Number(payment.amount));
    const newStatus =
      !moved && inv.status === InvoiceStatus.PAID
        ? inv.status
        : statusFromPayments(newPaid, total, inv.dueDate, inv.status, tz, "NOT_PAID");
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
      include: INVOICE_WITH_PAYMENTS,
    });
    const by: any = { actor: opts.user, tenantId: deps.prisma.getTenantId() };
    const locked: any = { invoice: updated, payments: updated.payments };
    if (spare && !(await moveOrderlessCutInTx(deps, tx, locked, updated, by))) assertEditFits(fits);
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
  body?: StaffVoidBody,
) {
  const opts = { body, door: "payment-delete" as const };
  return runStaffVoid(deps, invoiceId, paymentId, user, opts, async (tx, undone) => ({
    ...(await tx.invoice.findUnique({ where: { id: invoiceId }, include: INVOICE_WITH_PAYMENTS })),
    ...(undone?.paidBack && { paidBack: undone.paidBack }),
  }));
}

/** `voidPayment` (W-1899): the staff void, reporting what it undid when the receipt had kept credit. */
export async function voidPayment(
  deps: InvoicePaymentsDeps,
  invoiceId: string,
  paymentId: string,
  user: TillUser,
  body?: StaffVoidBody,
) {
  return runStaffVoid(
    deps,
    invoiceId,
    paymentId,
    user,
    { body, door: "payment-void" },
    async (_tx, undone, storedReason) => ({
      success: true as const,
      ...(body?.reason && { reason: storedReason }), // what was stored, which may not be what was sent
      ...undone,
    }),
  );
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
  // W-1903 R3: a fee on a written-off invoice bills on its own invoice; its number is reserved here, off the transaction
  const feePlan = await planNsfFeeInvoice(deps, { invoiceId, paymentId, dto, tz, till, by });
  return checkBounce.runCheckStatusTx(deps.prisma, args, async (tx, after, bounce) => {
    // PR-2: same Invoice FOR UPDATE lock, taken BEFORE touching the payment row and in the same order as the
    // other payment writers. SA-750r3: a BOUNCED counter payment takes the shared close lock first.
    if (bounce) await lockKeptCreditInTx(tx, bounce);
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
      select: { ...GROW_INVOICE_SELECT, customerId: true },
    });
    // W-1903 R4: a fee on a written-off invoice bills on its own invoice (bounce-fee: bills separately through
    // nsf-fee-invoice.ts); it needs a billable customer, the acknowledgement and a sound ledger, then the plan from above
    const separate = fee > 0 && !!onInvoice && feeBillsSeparately(onInvoice);
    if (separate) await assertFeeCustomerBillable(tx, onInvoice!); // before the ack gate: one confirm covers it
    const { grow } = onInvoice
      ? await gateWriteOffGrow(tx, onInvoice, payment, "bounce", dto)
      : { grow: false };
    // the status moved after the plan, or a merge moved the invoice to another customer (the plan's terms are that
    // customer's): never mint in here (B100), the staff retries and the plan is made again
    if (separate && (!feePlan || feePlan.customerId !== onInvoice!.customerId))
      throw feePlanMissing();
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
        voidedById: payAudit.paymentAuditActor(by).userId, // W-1503 K2a: no voidedAt here, the bounce keeps bouncedAt
        voidReason: "BOUNCED",
        // W-1903: the link to the fee's own invoice rides this one write (a lost race matches 0 rows and aborts below, so no
        // orphan link or invoice); absent, never null, when the fee stays on the invoice
        ...(separate && { nsfFeeInvoiceId: feePlan!.feeInvoiceId }),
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
    const inlineFee = fee > 0 && !separate; // a separate fee never touches this invoice (its total, its write-off events)
    if (inlineFee) {
      const feeLine = nsfFeeLineData(payment, fee); // W-1903 R2: the one line builder (systemKind is stamped there)
      await tx.invoiceItem.create({
        data: {
          invoiceId,
          position: await nextTailPosition(tx, invoiceId), // W-1187: appended LAST (max + 1)
          description: feeLine.description,
          qty: feeLine.qty,
          unitPrice: feeLine.unitPrice,
          discount: feeLine.discount,
          taxRate: feeLine.taxRate,
          subtotal: feeLine.subtotal,
          systemKind: feeLine.systemKind,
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
        ...(inlineFee ? { subtotal: newSubtotal, total: newTotal } : {}),
      },
    });
    // Sales agents & commissions: BOUNCED flips the payment to VOID, which
    // drops the collection ratio — sync releases less (or no) payable. The
    // DEPOSITED/CLEARED branches above change no balances, so no hook there.
    await deps.commissionEngine.syncInvoiceCommissionSafe(invoiceId, tx);
    // W-1903 R4 (f): the fee's own invoice, after the commission sync, in this transaction (the plan's number)
    const feeInvoice = separate
      ? await billNsfFeeInvoiceInTx(
          tx,
          after,
          { ...deps, tenantId: deps.prisma.getTenantId() },
          feePlan!,
          { payment, fee, customerId: onInvoice!.customerId },
        )
      : null;

    after.defer(deps.gateway).emitInvoiceUpdated(deps.prisma.getTenantId(), {
      invoiceId,
      invoiceNumber: invoice.invoiceNumber,
      customerId: invoice.customerId,
      status: newStatus,
      total: newTotal,
    });
    const voidDeps = keptCreditDeps(deps);
    const check = await checkBounce.bounceCheckInTx(voidDeps, tx, after, bounce, { by, now, tz });
    return {
      success: true,
      checkStatus: "BOUNCED" as CheckStatus,
      ...(check && { check }),
      ...(feeInvoice && { feeInvoice }),
    };
  });
}

const INVOICE_WITH_PAYMENTS = {
  customer: { select: { id: true, businessName: true } },
  items: true,
  payments: { orderBy: { createdAt: "desc" } },
} as const;

/** The void body a staff client sends: the write-off ack and, for a receipt that kept credit, why (W-1899). */
export type StaffVoidBody = WriteOffGrowAck & { reason?: PaymentVoidClientReason };

/**
 * W-1899 (panel decision 2026-12-10, D1): THE staff void opener, used by `voidPayment`, `deletePayment` and a PATCH with
 * status VOID. Order: read the row's customer; the advisory order-merge lock on that customer (the advance apply's lock,
 * no second one); under it the kept-credit set and till scopes; then ONE transaction under `retryOnTxConflict` with the
 * kept-credit budget: till locks, invoices FOR UPDATE id-sorted, advances FOR UPDATE, the set re-read, the till window
 * check on the clicked row, then the table:
 *
 *   row not confirmed, or its receipt kept no credit   plain void (the reason sent is recorded)
 *   confirmed, credit kept, no reason                  409 VOID_REASON_REQUIRED with the impact, nothing written
 *   ... STAFF_VOID                                     refuse an unreconciled or too wide credit; else undo its uses
 *                                                      (SOURCE_VOIDED), reverse the advance, bill what was paid back
 *                                                      out of it, THEN void the row
 *   ... MISAPPLIED                                     void the row only; the credit stays as it is
 *
 * An unconfirmed row never runs the undo and never needs a reason: its money never counted as received.
 */
export async function runStaffVoid<T>(
  deps: InvoicePaymentsDeps,
  invoiceId: string,
  paymentId: string,
  user: TillUser,
  opts: { body?: StaffVoidBody; door: "payment-void" | "payment-delete" },
  finish: (
    tx: any,
    undone: PaymentVoidUndoResult | null,
    storedReason?: PaymentVoidClientReason,
  ) => Promise<T>,
): Promise<T> {
  const tz = await tenantTimeZone(deps.prisma); // SA-495a: the tenant's due day, once per call
  const customerId = await customerOfPayment(deps.prisma.forTenant(), invoiceId, paymentId);
  if (!customerId) throw new NotFoundException("Payment not found");
  const voidDeps = keptCreditDeps(deps);
  const reason = opts.body?.reason;
  return withKeptCreditLock(customerId, async () => {
    const plan = await planKeptCredit(deps.prisma, paymentId, user);
    if (!plan) throw new NotFoundException("Payment not found");
    const till = plan.scopes.get(invoiceId) ?? null; // SA-750r3 + W-870 (VOID_SALE), judged in the plan
    return retryOnTxConflict(`staff void ${paymentId}`, () =>
      withAfterCommit(
        deps.prisma,
        async (tx, after) => {
          await lockKeptCreditInTx(tx, plan);
          if (opts.door === "payment-delete") {
            const inv = await tx.invoice.findUnique({
              where: { id: invoiceId },
              select: { status: true },
            });
            if (!inv) throw new NotFoundException("Invoice not found");
            if (inv.status === InvoiceStatus.VOID)
              throw new BadRequestException("Cannot delete payment on voided invoice");
          }
          const payment = await tx.invoicePayment.findFirst({
            where: { id: paymentId, invoiceId },
          });
          if (!payment) throw new NotFoundException("Payment not found");
          // scan-ok: draft-payment-not-void — a same-row already-VOID no-op of a delete, never a sibling sum/capacity check.
          if (opts.door === "payment-delete" && payment.status === "VOID") return finish(tx, null);
          await counterPay.assertPaymentOpen(tx, till, invoiceId, paymentId);
          // W-1503 K2b: a check is PAID when recorded, so MISAPPLIED waits for the bank to clear it
          if (
            reason === "MISAPPLIED" &&
            payment.status !== "VOID" &&
            payment.method === "CHECK" &&
            payment.checkStatus !== CheckStatus.CLEARED
          )
            throw new ConflictException(
              "This check hasn't cleared yet. Mark it cleared, or void it as a staff void.",
            );
          const impact = keptCreditImpact(await readKeptCreditFacts(tx, plan.set), payment.status);
          let undone: PaymentVoidUndoResult | null = null;
          if (impact.reasonRequired) {
            if (!reason)
              throw new ConflictException({
                code: API_ERROR_CODES.VOID_REASON_REQUIRED,
                message: `This payment left $${roundMoney(impact.credit).toFixed(2)} of credit. Say whether the money never arrived or went on the wrong invoice. On the phone, void it on the web instead.`,
                impact,
              });
            if (reason === "STAFF_VOID") {
              if (!impact.reconciled) {
                // The one reconciliation, summed: credit less its live uses and its paid refunds should be left unspent.
                const expectedCredit = roundMoney(
                  impact.credit -
                    impact.uses.reduce((t, u) => roundMoney(t + u.amount), 0) -
                    (impact.paidOut ?? 0),
                );
                const foundCredit = impact.unspent;
                throw new ConflictException({
                  code: API_ERROR_CODES.KEPT_CREDIT_UNRECONCILED,
                  message: `The credit this payment left should have $${roundMoney(expectedCredit).toFixed(2)} unspent, but the account shows $${roundMoney(foundCredit).toFixed(2)}. Nothing was changed. Check the customer's credit and refunds, fix the difference, then void again.`,
                  expectedCredit,
                  foundCredit,
                  impact,
                });
              }
              if (impact.tooWide)
                throw new ConflictException({
                  code: API_ERROR_CODES.KEPT_CREDIT_TOO_WIDE,
                  message: `This credit was used ${impact.useCount} times, more than one void can reopen (${impact.maxUses}). Remove the credit from some invoices first. Nothing was changed.`,
                  useCount: impact.useCount,
                  maxUses: impact.maxUses,
                });
              const r = await undoKeptCreditInTx(voidDeps, tx, after, plan, {
                by: user,
                now: new Date(),
                tz,
                reason: "SOURCE_VOIDED",
                door: opts.door,
                note: "payment voided as never received",
              });
              undone = r && {
                voidedUseIds: r.voidedUseIds,
                skippedUseIds: r.skippedUseIds,
                reversedAdvanceIds: r.advances
                  .filter((a) => !a.alreadyFrozen)
                  .map((a) => a.advanceId),
                ...(r.paidBack && { paidBack: r.paidBack }),
              };
            }
          }
          // W-1503 K2b: MISAPPLIED says the money arrived, so a row that never cleared is never stamped with it
          const storedReason: PaymentVoidClientReason =
            (payment.status === CONFIRMED_STATUS && reason) || "STAFF_VOID";
          const why = {
            reason: storedReason,
            ...(reason && reason !== storedReason && { requestedReason: reason }),
          };
          await deps.svc.voidPaymentInTx(
            tx,
            after,
            invoiceId,
            paymentId,
            tz,
            { ...payAudit.staffVoid(user), ...why },
            opts.door,
            opts.body,
          );
          return finish(tx, undone, storedReason);
        },
        { timeout: KEPT_CREDIT_TX_BUDGET_MS },
      ),
    );
  });
}

/** `GET /invoices/:id/payments/:paymentId/void-impact`: what a staff void of this row would reopen. Read-only. */
export async function getPaymentVoidImpact(
  deps: InvoicePaymentsDeps,
  invoiceId: string,
  paymentId: string,
): Promise<PaymentVoidImpact> {
  const db = deps.prisma.forTenant();
  const row = await db.invoicePayment.findFirst({
    where: { id: paymentId, invoiceId },
    select: { status: true },
  });
  const set = row ? await readKeptCreditSet(db, paymentId) : null;
  if (!row || !set) throw new NotFoundException("Payment not found");
  return keptCreditImpact(await readKeptCreditFacts(db, set), row.status);
}

/** The fields a PATCH with status VOID may not carry besides amount and method: void and edit are separate (D3). */
const EDIT_FIELDS_WITH_VOID = [
  "reference",
  "checkNumber",
  "checkDate",
  "bankName",
  "notes",
  "paidAt",
  "settledAt",
  "bankCharges",
] as const;

/**
 * W-1899 D3: a PATCH with status VOID on a stored non-VOID row is a staff void, through the one opener (no reason: an
 * unconfirmed row needs none, and a confirmed row whose receipt kept credit is refused with the impact). Its amount
 * (rounded on both sides) and method must equal the stored row and no other edit field may be sent. Null: not a void.
 */
async function voidThroughOpener(
  deps: InvoicePaymentsDeps,
  invoiceId: string,
  paymentId: string,
  dto: UpdatePaymentDto,
  user: Parameters<typeof counterPay.voidScope>[2],
) {
  // scan-ok: draft-payment-not-void — the edit's own requested status, never a sibling sum or capacity check.
  if (dto.status !== "VOID") return null;
  const stored = await deps.prisma
    .forTenant()
    .invoicePayment.findFirst({ where: { id: paymentId, invoiceId } });
  // scan-ok: draft-payment-not-void — one row's own status (stored -> written), never a sibling sum.
  if (!stored || stored.status === "VOID") return null;
  const asked = withStored(dto, stored);
  const same =
    roundMoney(asked.amount) === roundMoney(Number(stored.amount)) &&
    asked.method === stored.method &&
    !EDIT_FIELDS_WITH_VOID.some(
      (k) => (dto as unknown as Record<string, unknown>)[k] !== undefined,
    );
  if (!same)
    throw new ConflictException({
      code: API_ERROR_CODES.PAYMENT_VOID_EDIT_MIXED,
      message:
        "Void and edit are separate. Void the payment as it is, or save your edit without voiding.",
    });
  return runStaffVoid(
    deps,
    invoiceId,
    paymentId,
    user as TillUser,
    { door: "payment-void" },
    (tx) => tx.invoice.findUnique({ where: { id: invoiceId }, include: INVOICE_WITH_PAYMENTS }),
  );
}

/**
 * W-1899 D4, under the invoice lock: on a confirmed row whose receipt kept credit (an advance sourced to its group that
 * is not reversed) a changed amount, or a PAID to DRAFT un-confirm, is 409 KEPT_CREDIT_AMOUNT_LOCKED. Lowering the
 * amount would leave the credit standing for money that never arrived as recorded; the way is "Void and record the
 * receipt again". Every other field saves.
 */
async function assertKeptCreditAmountOpen(
  tx: any,
  payment: { id: string; status: string; amount: unknown; paymentGroupId: string | null },
  amount: number,
  newStatus: string,
) {
  if (payment.status !== "PAID") return;
  const changed = roundMoney(Number(payment.amount)) !== amount || newStatus !== "PAID";
  if (!changed) return;
  if (!(await receiptStillHoldsCredit(tx, payment))) return;
  throw new ConflictException({
    code: API_ERROR_CODES.KEPT_CREDIT_AMOUNT_LOCKED,
    message:
      "This payment left credit, so its amount can't be edited in place. Void it and record the receipt again.",
  });
}
