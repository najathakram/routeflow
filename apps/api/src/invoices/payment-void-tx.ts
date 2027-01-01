import { BadRequestException, NotFoundException } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import {
  creditAdvanceBalanceInTx,
  isFrozenByBouncedCheck,
  LIVE_ADVANCE_USE_WHERE,
  REVERSED_SUFFIX,
} from "../customers/advance-balance-write";
import type { AfterCommit } from "../common/after-commit";
import { statusFromPayments } from "./invoice-status";
import { CONFIRMED_PAYMENT, sumConfirmed } from "./payment-predicates";
import { auditPaymentEvent, type PaymentVoidWhy } from "./payment-audit";
import { assertNotWrittenOff, type WriteOffGrowAck, type WrittenOffDoor } from "./written-off-rule";
import {
  gateWriteOffGrow,
  growWriteOffInTx,
  isExternalPaymentMethod,
  GROW_INVOICE_SELECT,
} from "./written-off-grow";

/** The collaborators the single-payment void needs, bound by the caller (InvoicesService passes its own). */
export interface PaymentVoidTxDeps {
  reverseRunAdvancesInTx: (
    tx: any,
    args: { runId: string | null | undefined; stopId: string; reason: string },
  ) => Promise<number>;
  /** The realtime gateway: its emits are queued on the caller's AfterCommit, never fired inside the tx. */
  gateway: { emitInvoiceUpdated(tenantId: string | null | undefined, payload: unknown): unknown };
  commissionEngine: { syncInvoiceCommissionSafe(invoiceId: string, db?: any): Promise<unknown> };
  tenantId: string | null | undefined;
}

/** The VOID write of ONE payment row, by its own id, and its `payment.voided` audit row. The caller holds the invoice lock and settles the rest. */
async function stampPaymentVoidInTx(
  tx: any,
  tenantId: string | null | undefined,
  paymentId: string,
  payment: any,
  why: PaymentVoidWhy,
) {
  const voidedAt = new Date();
  await tx.invoicePayment.update({
    where: { id: paymentId },
    data: {
      status: "VOID" as any,
      voidedAt,
      voidedById: why.actor.userId, // W-1503 K2a: who voided it and why live on the row too (L-125: new rows only)
      voidReason: why.reason,
    },
  });
  await auditPaymentEvent(tx, {
    tenantId,
    kind: "voided",
    paymentId,
    invoiceId: payment.invoiceId,
    groupId: payment.paymentGroupId ?? null,
    actor: why.actor,
    reason: why.reason,
    requestedReason: why.requestedReason,
    before: payment,
    after: { ...payment, status: "VOID", voidedAt },
  });
}

/** Credit spent on an invoice that `undoKeptCreditInTx` left in place (A6: it was written off) when its own payment bounced or was voided. */
export function goneCreditUses(db: any, invoiceId: string): Promise<any[]> {
  return db.invoicePayment.findMany({
    where: {
      invoiceId,
      ...LIVE_ADVANCE_USE_WHERE,
      advancePayment: { balance: 0, reference: { endsWith: REVERSED_SUFFIX } },
    },
    include: { advancePayment: true },
  });
}

/**
 * W-3625: the write-off is taken back, so what A6 left in place is undone now: money that never arrived pays nothing.
 * The advance is reversed already and takes nothing back. Returns the voided ids; the caller sets the invoice's status.
 */
export async function voidGoneCreditUsesInTx(
  tx: any,
  tenantId: string | null,
  invoiceId: string,
  actor: PaymentVoidWhy["actor"],
): Promise<string[]> {
  const uses = await goneCreditUses(tx, invoiceId);
  for (const { advancePayment, ...use } of uses) {
    const bounced = await isFrozenByBouncedCheck(tx, advancePayment);
    const reason = bounced ? "SOURCE_BOUNCED" : "SOURCE_VOIDED";
    await stampPaymentVoidInTx(tx, tenantId, use.id, use, { reason, actor });
  }
  return uses.map((u) => u.id);
}

/**
 * Void ONE payment inside the caller's transaction (SA-762r: the tx variant of InvoicesService.voidPayment, moved
 * VERBATIM so there is one writer): the invoice row lock, the VOID status write, the advance-wallet inverse, the
 * run-advance reversal, the invoice status recompute and the queued gateway emit. `tz` is the tenant's zone, read
 * once by the caller before opening the transaction. voidPayment wraps it in its own tx; the counter-sale void
 * calls it for every counter tender row inside the void's Serializable tx.
 *
 * W-1503 H-2: the VOID write stamps `voidedAt` in the same update, and the void writes one `payment.voided` audit
 * row (actor and reason from `why`) in this transaction.
 */
export async function voidPaymentInTx(
  deps: PaymentVoidTxDeps,
  tx: any,
  after: AfterCommit,
  invoiceId: string,
  paymentId: string,
  tz: string | null,
  why: PaymentVoidWhy,
  // W-1797: REQUIRED, so a new caller that names no door fails tsc; the refusal's sentence is that door's.
  door: WrittenOffDoor,
  ack?: WriteOffGrowAck,
) {
  // PR-2 review (routeflow-Lead, 2026-09-16): same Invoice FOR UPDATE lock as
  // updatePayment/recordPayment/deletePayment, taken BEFORE touching the
  // payment row, and in the same order — voidPayment previously took no lock
  // at all, so a concurrent updatePayment/recordPayment/deletePayment on the
  // same invoice could deadlock against it or race on a stale balance read.
  await tx.$executeRaw`SELECT id FROM "Invoice" WHERE id = ${invoiceId} FOR UPDATE`;
  const payment = await tx.invoicePayment.findFirst({
    where: { id: paymentId, invoiceId },
  });
  if (!payment) throw new NotFoundException("Payment not found");
  // W-1797: a WRITTEN_OFF invoice is never restated. Internal rows (credit, advance) are always refused; an outside
  // row (cash, check) comes back only on an acknowledged request, and then joins the write-off (box 1 (a)).
  const locked = await tx.invoice.findUnique({
    where: { id: invoiceId },
    select: GROW_INVOICE_SELECT,
  });
  let grow = false;
  // scan-ok: draft-payment-not-void — a single-row (id-scoped) check of the row being voided, never a sibling sum.
  if (payment.status !== "VOID" && locked?.status === InvoiceStatus.WRITTEN_OFF) {
    if (!isExternalPaymentMethod(payment.method))
      assertNotWrittenOff(locked.status, door, locked.invoiceNumber);
    grow = (await gateWriteOffGrow(tx, locked, payment, door, ack)).grow;
  }
  if (payment.status === "VOID") throw new BadRequestException("Payment already voided");
  if ((payment.method as any) === "CREDIT_NOTE") {
    throw new BadRequestException(
      "This payment is an applied credit memo. Un-apply it from the credit memo instead so the credit's balance is restored.",
    );
  }

  // ADVANCE applications debited AdvancePayment.balance when applied
  // (customers.service.applyAdvancePaymentToInvoice). Voiding the
  // application returns those dollars to the customer's advance wallet —
  // advances have no status machinery, so a balance increment is the complete
  // inverse. Without this the wallet is silently understated (the bug credit
  // notes had before their unapply primitive).
  if ((payment.method as any) === "ADVANCE" && (payment as any).advancePaymentId) {
    // W-1556: the one conditional write; a reversed advance takes nothing back (coded 409, tx rolls back).
    await creditAdvanceBalanceInTx(
      tx,
      (payment as any).advancePaymentId,
      Number(payment.amount),
      {},
      {
        action: "customer-credit.recredited",
        refs: [
          { type: "InvoicePayment", id: paymentId },
          { type: "Invoice", id: invoiceId },
        ],
      },
    );
  }

  await stampPaymentVoidInTx(tx, deps.tenantId, paymentId, payment, why);

  // Recompute invoice status treating this payment as $0. F03/R1: CONFIRMED
  // (PAID) rows only — an unconfirmed DRAFT payment left on the invoice must
  // not be counted as paid.
  const invoice = await tx.invoice.findUnique({
    where: { id: invoiceId },
    include: {
      payments: { where: CONFIRMED_PAYMENT },
      order: { select: { routeRunId: true, routeRunStopId: true } },
    },
  });
  if (!invoice) throw new NotFoundException("Invoice not found");

  // B306: a driver's at-door over-collection on this stop is booked as an
  // AdvancePayment tagged RUN:<runId>:STOP:<stopId> (recordDeliveryPaymentInTx).
  // Once every confirmed door payment for the stop is voided, that advance
  // no longer reflects real collected money — reverse it too, or the run's
  // cash reconciliation keeps summing it forever.
  const runStopId = (invoice as any).order?.routeRunStopId;
  const runIdForAdvance = (invoice as any).order?.routeRunId;
  // W-1899 (B306 slice): only a CONFIRMED outside-money row (cash, check, card) was door money. A DRAFT row, or an ADVANCE
  // use the undo voids on the stop's invoice, never counted as collected, so voiding it never reverses the stop's advance.
  if (runStopId && payment.status === "PAID" && isExternalPaymentMethod(payment.method)) {
    const remainingConfirmed = await tx.invoicePayment.count({
      where: { ...CONFIRMED_PAYMENT, invoice: { order: { routeRunStopId: runStopId } } },
    });
    if (remainingConfirmed === 0) {
      await deps.reverseRunAdvancesInTx(tx, {
        runId: runIdForAdvance,
        stopId: runStopId,
        reason: "door payments voided",
      });
    }
  }

  if (grow)
    await growWriteOffInTx(
      { prisma: { getTenantId: () => deps.tenantId ?? null } },
      tx,
      invoiceId,
      why.actor?.userId ?? null,
    );
  const totalPaid = sumConfirmed(invoice.payments.filter((p) => p.id !== paymentId));
  const newStatus = statusFromPayments(
    totalPaid,
    Number(invoice.total),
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
    },
  });

  after.defer(deps.gateway).emitInvoiceUpdated(deps.tenantId, {
    invoiceId,
    invoiceNumber: invoice.invoiceNumber,
    customerId: invoice.customerId,
    status: newStatus,
    total: Number(invoice.total),
  });
  await deps.commissionEngine.syncInvoiceCommissionSafe(invoiceId, tx);
  return { success: true };
}
