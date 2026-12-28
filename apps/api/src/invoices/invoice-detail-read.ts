import { Prisma } from "@prisma/client";
import { overdueCutoff } from "../common/calendar-date";
import { computeDepositFields } from "./deposit-fields";
import { classifyInvoiceBalance } from "./invoice-balance-classify";
import { splitConfirmed } from "./payment-predicates";
import { overpaidByOf } from "./invoice-status";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";

/**
 * The derived read-time fields of InvoicesService.findOne (moved verbatim out of invoices.service.ts,
 * #2717, to keep the size ratchet's ceiling): the confirmed-payment split, balance due, overdue and
 * the deposit fields. `inv` is the loaded invoice with its `payments`.
 */
export function deriveInvoiceDetailFields(
  inv: any,
  now: Date = new Date(),
  timeZone: string | null = null,
) {
  // F03/R1: CONFIRMED (PAID) payments only. VOID payments (manually voided OR
  // bounced checks) must not count toward the paid amount - and neither must an
  // unconfirmed DRAFT one; every other paid-sum in this file matches.
  //
  // B421: paidAmount is CASH-ONLY; creditApplied/advanceApplied are separate
  // - see findAll's matching comment for why balanceDue/deposit still use
  // the full confirmed total.
  const { cash: paidAmount, creditApplied, advanceApplied } = splitConfirmed(inv.payments);
  const totalConfirmed = paidAmount + creditApplied + advanceApplied;
  // SA-770: balance and overdue come from the ONE classifier (RF-202: invoice due today is NOT
  // overdue). Row 308: `timeZone` is the invoice tenant's zone, resolved once per request by the caller,
  // so this flag agrees with the list filter and KPI tiles; a caller with no zone (null) judges the UTC day.
  const cutoff = overdueCutoff(now, timeZone);
  const { balanceDue, isOverdue } = classifyInvoiceBalance(inv, cutoff);
  // The deposit's "today" is the same tenant-zone day (the cutoff is that day's UTC-midnight stamp).
  const todayIso = cutoff.toISOString().slice(0, 10);
  const { depositAmount, depositOverdue } = computeDepositFields(inv, totalConfirmed, todayIso);
  return {
    balanceDue,
    overpaidBy: overpaidByOf(inv.total, paidAmount), // SA-763r P-3: external cash beyond the total
    paidAmount,
    creditApplied,
    advanceApplied,
    isOverdue,
    depositAmount,
    depositOverdue,
  };
}

/** W-3086: a change to a draft never sent is in the history, but doesn't mark the invoice Revised. Most rows have no flag. */
const path = ["unsent"];
const NOT_BEFORE_SENT = {
  OR: [{ meta: { path, equals: Prisma.AnyNull } }, { meta: { path, not: true } }],
};

/**
 * SA-763r P-3 (R5.1): the derived `revisedAt` — when the invoice's final document was last restated by an
 * order edit (the latest `invoice.revised` audit row), keyed by invoice id. It is not the issue date (W-3148:
 * a sent sale's edit can move that too). One grouped read; `db` is the tenant client.
 */
export async function revisedAtByInvoice(
  db: { auditLog: { groupBy(args: any): Promise<any[]> } },
  invoiceIds: string[],
): Promise<Map<string, Date>> {
  if (invoiceIds.length === 0) return new Map();
  const rows = await db.auditLog.groupBy({
    by: ["entityId"],
    where: {
      entityType: "invoice",
      action: AUDIT_ACTIONS.INVOICE_REVISED,
      entityId: { in: invoiceIds },
      ...NOT_BEFORE_SENT,
    },
    _max: { createdAt: true },
  });
  return new Map(rows.filter((r) => r.entityId).map((r) => [r.entityId, r._max.createdAt]));
}

/** The stored action of a revision row, for the list's one merged audit read (invoice-moved-from.ts; the IF-2b census keeps the name here). */
export const INVOICE_REVISED_ACTION = AUDIT_ACTIONS.INVOICE_REVISED;

/** IF-2b: the `invoice.revised` rows of one invoice (the revision record; read by the revisions list and the count). */
export const revisedRowsOf = (invoiceId: string) => ({
  entityType: "invoice",
  entityId: invoiceId,
  action: AUDIT_ACTIONS.INVOICE_REVISED,
});
