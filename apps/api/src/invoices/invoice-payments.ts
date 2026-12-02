/**
 * Hygiene C1b (SA-065 recipe): the invoice payment write bodies, moved verbatim out of invoices.service.ts
 * (size ratchet). Each keeps its name and its delegate on InvoicesService, so callers and spies are unchanged.
 * The only rewrites, proven by scripts/verbatim-move-check.mjs: `this.x` -> `deps.x` for a field and
 * `this.m(` -> `deps.svc.m(` for a call back through the service.
 */
import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { assertEditFits, assertPaymentFits, flagUnconfirmedOverReserved } from "./confirmed-basis";
import { statusFromPayments } from "./invoice-status";
import { creditAdvanceBalanceInTx } from "../customers/advance-balance-write";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { givenPaidInstant, settledInstantOf } from "../common/paid-instant";
import { resolveEditedPaymentDates } from "./payment-edit-dates";
import { roundMoney } from "@routeflow/pricing";
import * as du from "./invoice-display-unit";
import { CONFIRMED_PAYMENT, sumConfirmed } from "./payment-predicates";
import { PAYABLE } from "./invoice-status-sets";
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
import { AfterCommit, withAfterCommit } from "../common/after-commit";
import * as payAudit from "./payment-audit"; // W-1503 H-2: payment.* audit rows and the void date
import { assertPayable } from "./invoice-send-guard";
import type { PrismaService } from "../prisma/prisma.service";
import type { StorageService } from "../storage/storage.service";
import type { RouteFlowGateway } from "../gateways/routeflow.gateway";
import type { CommissionEngineService } from "../sales-agents/commission-engine.service";
import type { InvoicesService } from "./invoices.service";

/** The service's collaborators the moved bodies read, plus the service itself for calls back through it. */
export interface InvoicePaymentsDeps {
  prisma: PrismaService;
  gateway: RouteFlowGateway;
  commissionEngine: CommissionEngineService;
  storage: StorageService;
  svc: InvoicesService;
}

export async function writeInvoicePayment(
  deps: InvoicePaymentsDeps,
  id: string,
  dto: RecordInvoicePaymentDto,
  opts?: RecordPaymentOpts & CounterPayOpts,
) {
  const tz = await tenantTimeZone(deps.prisma); // SA-495a: the tenant's due day, once per call
  if ((dto.method as any) === "CREDIT_NOTE" || (dto.method as any) === "ADVANCE") {
    throw new BadRequestException(
      "Use the dedicated 'Apply Credit Note' or 'Apply Advance Payment' actions for these methods so the source balance is properly debited.",
    );
  }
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
        reference: dto.reference,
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

/**
 * Record a driver-collected payment at stop completion, resolving the target
 * invoice(s) SERVER-side from the delivered orders. The mobile client cannot
 * supply an invoiceId (Order has no invoiceId scalar and the run/stop payload
 * never carries one), which is why every at-door payment silently vanished.
 * Runs INSIDE the caller's transaction so it is atomic with stop completion.
 *
 * B663: this no longer reconciles the delivered orders' invoices itself — see
 * `reconcileDeliveredOrdersInTx`, which the caller (`completeWithPayment`) runs
 * unconditionally before this, whether or not there is a payment to record. This
 * function applies the lump-sum across the orders' non-VOID invoices OLDEST-first
 * (base invoice before any regulated `-R#` split siblings), capped at each
 * invoice's remaining. Each application finalizes a DRAFT→SENT (recomputeStatus
 * treats DRAFT as terminal, so a payment on a still-DRAFT invoice would never move
 * it off DRAFT) and is recorded the canonical way — an InvoicePayment row +
 * recomputeStatus over the non-VOID payment sum, NEVER the (non-existent) `balance`
 * scalar the old completeWithPayment code tried to decrement.
 *
 * @param context optional `{ runId, stopId }` used only to tag a booked
 *          over-collection advance's `reference` (`RUN:<runId>:STOP:<stopId>`).
 * @returns `applied` (< amount only when the orders' invoices were already
 *          covered, or there is a residual over-collection) plus `excess` — the
 *          undropped remainder. When the delivered orders resolve to exactly one
 *          customer, `excess` is booked as an AdvancePayment (`advancePaymentId`
 *          set); a multi-customer stop books no advance (`advancePaymentId`
 *          null) and the caller keeps its warn for that case.
 */
export async function recordDeliveryPaymentInTx(
  deps: InvoicePaymentsDeps,
  tx: any,
  after: AfterCommit, // #2175: the caller's queue — its transaction owns the flush
  orderIds: string[],
  amount: number,
  method: string,
  catalog: du.DisplayUnitCatalog | null, // SA-967: REQUIRED, loaded BEFORE the tx (loadUnitCatalog); null = legacy
  baseLabels: ReadonlyMap<string, string> | null, // SA-1029: REQUIRED, loaded BEFORE the tx (loadBaseLabels); null = nothing freezes
  context?: { runId?: string; stopId?: string },
): Promise<{
  applied: number;
  invoiceIds: string[];
  paymentIds: string[];
  excess: number;
  advancePaymentId: string | null;
}> {
  const tz = await tenantTimeZone(deps.prisma); // SA-495a: the tenant's due day, once per call
  if (!(amount > 0) || orderIds.length === 0)
    return { applied: 0, invoiceIds: [], paymentIds: [], excess: 0, advancePaymentId: null };
  // CREDIT_NOTE/ADVANCE must debit a source balance (see recordPayment); a driver
  // at-door collection is never one of these (On-account sends amount 0), so
  // refuse to book a phantom payment rather than bypass the source debit.
  if (method === "CREDIT_NOTE" || method === "ADVANCE")
    return { applied: 0, invoiceIds: [], paymentIds: [], excess: 0, advancePaymentId: null };

  // Payable statuses — exclude terminal VOID/WRITTEN_OFF: a written-off bad debt
  // must not swallow the cash (recomputeStatus can't advance it), which would also
  // starve a live sibling since we apply oldest-first.
  // (shared with credit-notes.service.ts via invoice-status-sets.ts, F09/R3a)

  // 2. The orders' payable invoices, oldest-first.
  const invoices = await tx.invoice.findMany({
    where: { orderId: { in: orderIds }, status: { in: PAYABLE } },
    orderBy: [{ createdAt: "asc" }, { invoiceNumber: "asc" }],
    select: {
      id: true,
      total: true,
      status: true,
      dueDate: true,
      invoiceNumber: true,
      customerId: true,
      tenantId: true,
    },
  });
  // NOTE: no early return when `invoices` is empty — the loop below is then a
  // no-op (`remaining` stays the full `amount`) and falls through to the tail,
  // where the whole collected amount becomes `excess` and is booked as an
  // advance via the order-lookup fallback below, instead of silently vanishing.

  // 3. Spread the lump-sum oldest-first, capped at each invoice's remaining.
  let remaining = roundMoney(amount);
  const invoiceIds: string[] = [];
  const paymentIds: string[] = [];
  for (const inv of invoices) {
    if (remaining <= 0.001) break;
    // Row-lock (like recordPayment) then read paid FRESH, so a concurrent
    // back-office payment on the same invoice can't also read 0 and over-collect.
    await tx.$executeRaw`SELECT id FROM "Invoice" WHERE id = ${inv.id} FOR UPDATE`;
    // SA-404f N1: the PAYABLE read above was taken before this lock — re-derive it under the lock.
    // An invoice voided / written off meanwhile is SKIPPED (the driver's cash goes to the next
    // invoice or the advance below), never written back over.
    const locked = await tx.invoice.findUnique({
      where: { id: inv.id },
      select: { status: true },
    });
    if (!locked || !(PAYABLE as string[]).includes(locked.status)) continue;
    inv.status = locked.status;
    // F03/R1: CONFIRMED (PAID) payments only.
    const priorPayments = await tx.invoicePayment.findMany({
      where: { invoiceId: inv.id, ...CONFIRMED_PAYMENT },
      select: { amount: true },
    });
    const total = Number(inv.total);
    const alreadyPaid = priorPayments.reduce((s: number, p: any) => s + Number(p.amount), 0);
    const invRemaining = roundMoney(total - alreadyPaid);
    if (invRemaining <= 0.001) continue;
    const applyHere = roundMoney(Math.min(remaining, invRemaining));

    // A delivered+paid order's invoice is genuinely issued; finalize a DRAFT
    // pending-mirror so recomputeStatus (DRAFT is terminal) can advance it.
    const wasDraft = inv.status === InvoiceStatus.DRAFT;
    const baseStatus = wasDraft ? InvoiceStatus.SENT : inv.status;

    const paymentNumber = await deps.svc.nextPaymentNumberInTx(tx);
    const pay = await tx.invoicePayment.create({
      data: {
        invoiceId: inv.id,
        amount: applyHere,
        method: method as any,
        paidAt: new Date(),
        status: "PAID" as any,
        paymentNumber,
        checkStatus: method === "CHECK" ? CheckStatus.RECORDED : null,
      },
    });
    // W-769 (W-707 folded): the confirmed basis and the spill stay; the displaced unconfirmed rows are flagged
    const at = { id: inv.id, tenantId: deps.prisma.getTenantId(), total };
    await flagUnconfirmedOverReserved(tx, at, pay.id);

    const newStatus = statusFromPayments(
      alreadyPaid + applyHere,
      total,
      inv.dueDate,
      baseStatus,
      tz,
      "NOT_PAID",
    );
    await tx.invoice.update({
      where: { id: inv.id },
      data: {
        status: newStatus,
        paidAt: newStatus === InvoiceStatus.PAID ? new Date() : null,
        ...(wasDraft ? { sentAt: new Date() } : {}),
      },
    });
    if (wasDraft) {
      await du.freezeIssueUnitsFromCatalog(tx, inv, catalog); // SA-827
      await du.writeIssueBaseLabels(tx, inv.id, inv.tenantId, baseLabels); // SA-1029: its own call, so no early return gates the word
    }
    await deps.commissionEngine.syncInvoiceCommissionSafe(inv.id, tx);
    after.defer(deps.gateway).emitInvoiceUpdated(deps.prisma.getTenantId(), {
      invoiceId: inv.id,
      invoiceNumber: inv.invoiceNumber,
      customerId: inv.customerId,
      status: newStatus,
      total,
    });

    invoiceIds.push(inv.id);
    paymentIds.push(pay.id);
    remaining = roundMoney(remaining - applyHere);
  }

  // 4. Never drop a residual over-collection: whatever is left of the driver's
  // cash after applying to every payable invoice becomes `excess`. When the
  // delivered orders resolve to exactly one customer, book it as an
  // AdvancePayment against that customer's wallet (the office's manual
  // payments-modal flow does the same thing at :5028 — this mirrors that
  // shape). A multi-customer stop is an anomaly today's UI can't produce
  // deliberately, so it books no advance and the caller keeps its warn.
  const excess = roundMoney(remaining);
  let advancePaymentId: string | null = null;
  if (excess > 0.001) {
    // Same-customer resolution: prefer the payable invoices already loaded
    // above (covers the common "invoice(s) existed" path); only when there
    // were none to load (the :4576 zero-payable-invoice case) fall back to
    // the orders themselves so the whole amount still resolves a customer
    // instead of being discarded.
    const customerIds =
      invoices.length > 0
        ? new Set(invoices.map((i: any) => i.customerId))
        : new Set(
            (
              await tx.order.findMany({
                where: { id: { in: orderIds } },
                select: { customerId: true },
              })
            ).map((o: any) => o.customerId),
          );
    if (customerIds.size === 1) {
      const [customerId] = customerIds;
      const advance = await tx.advancePayment.create({
        data: {
          customerId,
          amount: excess,
          balance: excess,
          method: method as any,
          receivedAt: new Date(),
          reference: context?.runId ? `RUN:${context.runId}:STOP:${context.stopId}` : null,
          notes: `Driver at-door over-collection — collected ${amount}, applied ${roundMoney(amount - remaining)} to invoice(s) ${invoiceIds.join(",")}; orders ${orderIds.join(",")}.`,
        },
      });
      advancePaymentId = advance.id;
    }
    // size !== 1 (0 orders resolved, or a multi-customer anomaly): no advance
    // booked — the caller logs/warns on the returned `excess` instead.
  }
  return {
    applied: roundMoney(amount - remaining),
    invoiceIds,
    paymentIds,
    excess,
    advancePaymentId,
  };
}

export async function updatePayment(
  deps: InvoicePaymentsDeps,
  invoiceId: string,
  paymentId: string,
  dto: UpdatePaymentDto,
  opts: RefCtx,
) {
  const tz = await tenantTimeZone(deps.prisma); // SA-495a: the tenant's due day, once per call
  if ((dto.method as any) === "CREDIT_NOTE" || (dto.method as any) === "ADVANCE") {
    throw new BadRequestException(
      "Cannot edit a payment to method CREDIT_NOTE or ADVANCE. Void this payment and apply the credit note / advance via the dedicated action.",
    );
  }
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

    const payment = inv.payments.find((p) => p.id === paymentId);
    if (!payment) throw new NotFoundException("Payment not found");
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

    // F03/R1: only a CONFIRMED (PAID) row funds the recomputed status — VOID and
    // DRAFT both contribute $0, mirroring recordPayment (:4415). Counting a DRAFT
    // here let an operator flip an invoice to PAID (and stamp paidAt) off money
    // nobody confirmed — either by editing an unconfirmed payment or by
    // un-confirming a real one — while sumConfirmed still reported the full
    // balance due: exactly the B11 damage class CONFIRMED_PAYMENT removes. The
    // remaining-balance guard below deliberately stays on the full amount so a
    // DRAFT still cannot be parked above the invoice total.
    const effectiveAmount = newPaymentStatus === "PAID" ? amount : 0;

    // F03/R1: the recomputed status still funds only off CONFIRMED (PAID)
    // payments — an unconfirmed DRAFT "other" payment must not inflate the
    // status any more than a VOID one.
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

    const guard = await edit.check(tx, payment, inv.customerId); // a NEW dedupe identity only
    const written = payAudit.withVoidStamp(payment.status, {
      amount,
      method: dto.method,
      reference: dto.reference,
      notes: dto.notes,
      ...(dated.movedPaidAt && { paidAt: dated.movedPaidAt }),
      ...(dated.keptSettledAt !== undefined && { settledAt: dated.keptSettledAt }),
      ...(dto.bankCharges !== undefined && { bankCharges: roundMoneyOrNull(dto.bankCharges) }),
      status: newPaymentStatus,
    });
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

export async function deletePayment(
  deps: InvoicePaymentsDeps,
  invoiceId: string,
  paymentId: string,
  user: TillUser,
) {
  const tz = await tenantTimeZone(deps.prisma); // SA-495a: the tenant's due day, once per call
  let imageKey: string | null = null;
  const till = await counterPay.voidScope(deps.prisma, invoiceId, user); // SA-750r3 + W-870
  const updated = await withAfterCommit(deps.prisma, async (tx, after) => {
    // PR-2: same Invoice FOR UPDATE lock, taken BEFORE touching the payment row and in the same order as
    // updatePayment/recordPayment. SA-750r3: a counter sale's shared close lock comes first.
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
    imageKey = payment.imageKey;
    if ((payment.method as any) === "CREDIT_NOTE") {
      throw new BadRequestException(
        "This payment is an applied credit note. Un-apply it from the credit note instead (POST /credit-notes/:id/unapply) so the credit's balance is restored.",
      );
    }

    // ADVANCE applications debited AdvancePayment.balance when applied
    // (customers.service.applyAdvancePaymentToInvoice). Deleting the
    // application returns those dollars to the customer's advance wallet —
    // advances have no status machinery, so a balance increment is the complete
    // inverse. Without this the wallet is silently understated (the bug credit
    // notes had before their unapply primitive). Skip when the payment is already
    // VOID: voidPayment already restored the balance, so re-crediting on delete
    // would double-credit the wallet.
    // scan-ok: draft-payment-not-void — a same-row already-VOID guard on the
    // payment being deleted, never a sibling sum/capacity check.
    if (
      (payment.method as any) === "ADVANCE" &&
      (payment as any).advancePaymentId &&
      payment.status !== "VOID"
    ) {
      // W-1556: the one conditional write; a reversed advance takes nothing back (coded 409, tx rolls back).
      await creditAdvanceBalanceInTx(tx, (payment as any).advancePaymentId, Number(payment.amount));
    }

    await tx.invoicePayment.delete({ where: { id: paymentId } });

    // F03/R1: exclude the deleted payment and count only CONFIRMED (PAID)
    // survivors — a VOID (bounced) or unconfirmed DRAFT payment left on the
    // invoice must not be counted as paid and mis-recompute the status.
    const remaining = sumConfirmed(inv.payments.filter((p) => p.id !== paymentId));
    const total = Number(inv.total);
    const newStatus = statusFromPayments(remaining, total, inv.dueDate, inv.status, tz, "NOT_PAID");
    const updated = await tx.invoice.update({
      where: { id: invoiceId },
      data: { status: newStatus, paidAt: newStatus === InvoiceStatus.PAID ? new Date() : null },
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
  // Best-effort storage cleanup AFTER the money tx commits — never do storage
  // I/O inside the tx, and never let a storage hiccup fail the delete. Only
  // remove the object once no sibling row (grouped standalone payment) still
  // references it.
  if (imageKey) {
    const stillRef = await deps.prisma.forTenant().invoicePayment.count({ where: { imageKey } });
    if (stillRef === 0) await deps.storage.delete(imageKey).catch(() => {});
  }
  return updated;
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
  return withAfterCommit(deps.prisma, async (tx, after) => {
    // PR-2: same Invoice FOR UPDATE lock, taken BEFORE touching the payment row and in the same order as the
    // other payment writers. SA-750r3: a BOUNCED counter payment takes the shared close lock first.
    await counterPay.lock(tx, till);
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
    return { success: true, checkStatus: "BOUNCED" as CheckStatus };
  });
}
