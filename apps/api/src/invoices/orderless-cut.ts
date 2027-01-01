import { CASH_METHOD_FILTER, roundMoney } from "@routeflow/pricing";
import { isPaidBackCharge } from "../common/invoiced-sales";
import { tenantTimeZone } from "../common/tenant-time-zone";
import type { CreditNotesService } from "../credit-notes/credit-notes.service";
import { hasSourceDeletedMarker } from "../credit-notes/sourced-credit-guard";
import {
  moveInvoiceExcessToCreditInTx,
  planExcessMoveInTx,
  type PlannedExcessMove,
} from "./excess-to-credit";
import { sourcedLiveNotesWhere } from "./invoice-void-tx";
import {
  EDITABLE_ISSUED_STATUSES,
  paymentCountsOf,
  readCorrectIssued,
} from "./invoice-edit-policy";
import {
  assertNotOverpaidByEdit,
  belowPaidBody,
  type EditMode,
  type IssuedEditCtx,
  type LockedInvoiceForEdit,
} from "./locked-invoice-edit";
import { correctsPayment } from "./paid-cut-choice";
import { sumConfirmed } from "./payment-predicates";
import { recorderOf } from "./payment-row-writer";

/**
 * W-2600: an issued invoice with no order (imported, or from the plain form) may be lowered below what was paid. Its paid
 * rows come down and each part becomes that payment's own sourced credit, by the order cut's own move
 * (`excess-to-credit.ts`), in the edit's transaction. One planner for the save and the preview. This module takes no lock
 * and opens no transaction.
 */

// discount-source: exempt (moves payments after the edit wrote its total; reads no discount mode)

type Payment = { amount: unknown; status: unknown; method?: unknown };
type Invoice = {
  id: string;
  status: string;
  orderId?: string | null;
  feeForPaymentId?: string | null;
  total: unknown;
  tenantId?: string | null;
};

const PAID_UP: readonly string[] = [...EDITABLE_ISSUED_STATUSES, "PARTIAL", "PAID"];

/** The excess of a cut this can move, judged from the invoice and its payment rows alone; 0 when it can't. */
function excessOf(invoice: Invoice, payments: readonly Payment[], newTotal: number): number {
  if (invoice.orderId || !PAID_UP.includes(invoice.status)) return 0;
  // W-3415: an invoice that bills paid-out credit keeps nothing over its total, a payment that clears late included
  const paidBack = isPaidBackCharge(invoice);
  if (!paidBack && !(roundMoney(newTotal) < roundMoney(Number(invoice.total)))) return 0;
  // Only confirmed outside money: a payment still to clear, applied credit or an advance keeps today's refusal.
  const { live, confirmed } = paymentCountsOf(payments);
  const applied = (p: Payment) =>
    p.status === "PAID" && CASH_METHOD_FILTER.notIn.includes(p.method as never);
  if (!paidBack && (live > confirmed || payments.some(applied))) return 0;
  return Math.max(0, roundMoney(sumConfirmed(payments as any) - roundMoney(newTotal)));
}

/**
 * W-3415: the credit and memos on a pay-out invoice, newest first. `from` can be given back. `stuck`, the memos whose own
 * invoice was deleted, may never be free credit: they can only pay the goods of the same save.
 */
async function appliedOn(db: any, invoiceId: string): Promise<{ from: any[]; stuck: any[] }> {
  const rows: any[] = await db.invoicePayment.findMany({
    where: {
      invoiceId,
      status: "PAID",
      OR: [{ advancePaymentId: { not: null } }, { creditNoteId: { not: null } }],
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  const gone = await Promise.all(
    rows.map((p) => p.creditNoteId && hasSourceDeletedMarker(db, p.creditNoteId)),
  );
  return { from: rows.filter((_, i) => !gone[i]), stuck: rows.filter((_, i) => gone[i]) };
}

/**
 * The move this cut would make, or null (today's answer). Reads only. What was paid with credit goes back to it first
 * (`from`); the rest of the excess becomes new credit, out of `move`'s payment. `said`: both, in the answers' own words.
 * What neither covers is `stuck`: `moved` of it pays the goods this save puts on their own invoice, never more than `goods`.
 */
export async function planOrderlessCut(
  db: any,
  invoice: Invoice,
  payments: readonly Payment[],
  newTotal: number,
  tenantId: string | null | undefined,
  goods = 0,
): Promise<{
  move?: PlannedExcessMove;
  from: any[];
  stuck: any[];
  moved: number;
  said: { creditCreated?: number; creditReturned?: number };
} | null> {
  const over = excessOf(invoice, payments, newTotal);
  const paidBack = isPaidBackCharge(invoice);
  if (!(over > 0) || !(paidBack || (await readCorrectIssued(db, tenantId)))) return null;
  // a memo of an amount names the invoice (a memo made with products names none)
  if (!paidBack && (await db.creditNote.count({ where: sourcedLiveNotesWhere(invoice.id) })))
    return null;
  const { from, stuck } = paidBack ? await appliedOn(db, invoice.id) : { from: [], stuck: [] };
  const creditReturned = Math.min(over, sumConfirmed(from));
  const outside = roundMoney(sumConfirmed(payments as any) - sumConfirmed([...from, ...stuck]));
  const moved = Math.max(0, roundMoney(over - creditReturned - outside));
  if (moved > goods) return null;
  const excess = roundMoney(over - creditReturned - moved);
  const returned = creditReturned ? { creditReturned } : {};
  if (!excess) return { from, stuck, moved, said: returned };
  const plan = await planExcessMoveInTx(db, {
    invoiceId: invoice.id,
    paid: roundMoney(Number(newTotal) + excess),
    projectedTotal: roundMoney(newTotal),
  });
  if (!plan || "heldBy" in plan) return null;
  const body = belowPaidBody(payments as Parameters<typeof belowPaidBody>[0], newTotal);
  const move = { invoiceId: invoice.id, rowId: plan.rowId, excess, body };
  return { move, from, stuck, moved, said: { creditCreated: excess, ...returned } };
}

/**
 * The save's below-paid judge, in place of `assertNotOverpaidByEdit`: silent only for a cut the planner can move. Asked
 * before the edit policy, so every other case keeps today's 409 and not the policy's reason.
 */
export async function judgeCutAgainstPaid(
  tx: any,
  locked: LockedInvoiceForEdit,
  newTotal: number,
  mode: EditMode,
  /** W-3415: what stays on this invoice, when the save puts the rest on another one. */
  own: number = newTotal,
): Promise<void> {
  const { invoice, payments } = locked;
  const goods = roundMoney(newTotal - own);
  if (
    mode === "ISSUED" &&
    (await planOrderlessCut(tx, invoice, payments, own, invoice.tenantId, goods))
  )
    return;
  assertNotOverpaidByEdit(payments, newTotal, invoice.total);
}

/** After the invoice is rewritten: moves the excess, and puts the new status, token and payments on `after`. False: none. */
export async function moveOrderlessCutInTx(
  deps: { creditNotes?: CreditNotesService },
  tx: any,
  locked: LockedInvoiceForEdit,
  after: any,
  edit: IssuedEditCtx,
): Promise<boolean> {
  const { invoice: before, payments } = locked;
  const total = roundMoney(Number(after.total));
  const goods = Number(after.goodsInvoice?.total ?? 0);
  const plan = await planOrderlessCut(tx, before, payments, total, edit.tenantId, goods);
  if (!plan) {
    assertNotOverpaidByEdit(payments, total, before.total);
    return false;
  }
  const { move, from, stuck, moved, said } = plan;
  const noCredit = await correctsPayment(tx, {
    answer: edit.paidCut,
    pending: move ? [move] : [],
  });
  if (noCredit) delete said.creditCreated; // W-3353: the payment goes down instead
  const tenantId = edit.tenantId ?? null;
  const timeZone = await tenantTimeZone(
    { tenantConfig: tx.tenantConfig, getTenantId: () => tenantId },
    { tenantId },
  );
  const ctx = { user: edit.actor as NonNullable<IssuedEditCtx["actor"]>, tenantId, timeZone };
  if (moved) {
    const to = { invoiceId: after.goodsInvoice.id, by: recorderOf(edit.actor, "STAFF") };
    await deps.creditNotes!.giveAppliedBackInTx(tx, ctx, stuck, moved, to);
  }
  if (said.creditReturned)
    await deps.creditNotes!.giveAppliedBackInTx(tx, ctx, from, said.creditReturned);
  if (moved || said.creditReturned) {
    const paidAt = before.paidAt ?? undefined; // over its total in between, yet paid since the same day
    await tx.invoice.update({ where: { id: before.id }, data: { paidAt } });
  }
  if (move) await moveInvoiceExcessToCreditInTx(tx, ctx, move, { confirmedOnly: true, noCredit });
  const now = await tx.invoice.findUnique({
    where: { id: before.id },
    select: { status: true, paidAt: true, updatedAt: true, payments: true },
  });
  Object.assign(after, now);
  after.invoicesRestated = [
    {
      invoiceId: before.id,
      invoiceNumber: after.invoiceNumber ?? null,
      fromStatus: before.status,
      toStatus: now.status,
      totalBefore: roundMoney(Number(before.total)),
      totalAfter: total,
      ...said,
    },
  ];
  return true;
}
