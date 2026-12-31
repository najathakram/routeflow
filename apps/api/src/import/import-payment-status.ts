import { InvoiceStatus } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import { isOverdue } from "../common/calendar-date";
import { confirmedBalance } from "../invoices/invoice-balance-classify";
import { CONFIRMED_STATUS, sumConfirmed } from "../invoices/payment-predicates";

/**
 * The Zoho payments import's status rule for ONE invoice from its payments — shared by the per-row
 * transaction (#2262: each payment and its invoice's status are one tx) and the end-of-run sweep, so
 * the two can never disagree.
 *
 * DRAFT, VOID and WRITTEN_OFF are deliberate user/system states that are never auto-flipped (an unsent
 * draft or a voided invoice with a past due date must not appear OVERDUE). CONFIRMED-only (F03/B11): a
 * payment counts once an operator confirmed it (`sumConfirmed`). A tenth of a cent of slack, matching
 * InvoicesService.recomputeStatus. Returns the change to write, or null when the status stays.
 */
const TERMINAL: InvoiceStatus[] = [
  InvoiceStatus.DRAFT,
  InvoiceStatus.VOID,
  InvoiceStatus.WRITTEN_OFF,
];

export function importPaymentStatus(
  inv: { status: InvoiceStatus; total: unknown; dueDate: Date | null },
  payments: Array<{ amount: unknown; status?: string }>,
  now: Date,
  // SA-964 §3 / SA-495a: REQUIRED (null = the tenant has no zone, i.e. UTC): OVERDUE once the due day has ENDED there.
  timeZone: string | null,
): { status: InvoiceStatus; paidAt: Date | null } | null {
  if (TERMINAL.includes(inv.status)) return null;
  const totalPaid = sumConfirmed(payments as any);
  const total = Number(inv.total);
  let next: InvoiceStatus;
  if (totalPaid >= total - 0.001) next = InvoiceStatus.PAID;
  else if (totalPaid > 0) next = InvoiceStatus.PARTIAL;
  else if (isOverdue(inv.dueDate, now, timeZone)) next = InvoiceStatus.OVERDUE;
  else next = inv.status;
  if (next === inv.status) return null;
  return { status: next, paidAt: next === InvoiceStatus.PAID ? now : null };
}

/**
 * W-1834: what a re-imported invoice row means for the money already on the invoice. `payments` = its rows that are not
 * VOID, read under the row lock; credit memos and customer credit are rows too, so no row = nothing has settled it. The
 * file's payment is written only then, and only for the total the file states. An invoice is never left Paid by the file
 * while `confirmedBalance` still finds money owed: `refusal` says so, and the caller writes nothing.
 */
export function importSettlement(
  invoiceTotal: unknown,
  payments: Array<{ amount: unknown; status: string }>,
  file: { status: InvoiceStatus; paid: number; total: number },
): { writePayment: boolean; refusal: string | null } {
  const owed = confirmedBalance(invoiceTotal, payments as any);
  const isPaid = file.status === InvoiceStatus.PAID;
  const writePayment =
    (isPaid || file.status === InvoiceStatus.PARTIAL) &&
    file.paid > 0.01 &&
    owed > 0 &&
    payments.length === 0;
  const disagrees = writePayment ? Math.abs(owed - file.total) > 0.01 : isPaid && owed > 0.01;
  if (!disagrees) return { writePayment, refusal: null };
  const next = payments.some((p) => p.status !== CONFIRMED_STATUS)
    ? "A payment on it still waits to be confirmed"
    : "Record the payment on the invoice";
  return {
    writePayment: false,
    refusal: `${roundMoney(owed).toFixed(2)} is owed on it here, but the file says ${roundMoney(file.paid).toFixed(2)} of ${roundMoney(file.total).toFixed(2)} was paid. Nothing was changed. ${next}`,
  };
}

/** A row the import refuses on purpose (reported by reason, not the generic "import failed"). */
export class ImportRowRefused extends Error {}

/**
 * SA-424 N1: an imported payment never lands on a VOID or WRITTEN_OFF invoice — checked on the row
 * the per-row tx has LOCKED, so a void committed while the import waited is refused, not written over.
 */
export function importPaymentRefusal(status: InvoiceStatus): string | null {
  if (status === InvoiceStatus.VOID) return "invoice is voided";
  if (status === InvoiceStatus.WRITTEN_OFF) return "invoice is written off";
  return null;
}
