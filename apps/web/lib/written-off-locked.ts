import { API_ERROR_CODES } from "@routeflow/types";
import { roundMoney } from "@routeflow/pricing";
import {
  writtenOffDoorCopy,
  writtenOffGrowConfirmCopy,
} from "@routeflow/types/payment-refusal-copy";

/**
 * W-1797: the 409 INVOICE_WRITTEN_OFF_LOCKED a money or status door answers on a WRITTEN_OFF invoice. A surface that
 * renders the refusal itself opts the app-wide toast out with `isWrittenOffLocked` (its `meta.localErrorToast`) and shows
 * `writtenOffLockedCopy`: the door's fixed sentence, never the body's `message`.
 */
function bodyOf(err: unknown): Record<string, unknown> | null {
  const data = (err as { response?: { data?: unknown } } | null | undefined)?.response?.data;
  return data && typeof data === "object" ? (data as Record<string, unknown>) : null;
}

export function isWrittenOffLocked(err: unknown): boolean {
  return bodyOf(err)?.code === API_ERROR_CODES.INVOICE_WRITTEN_OFF_LOCKED;
}

export function writtenOffLockedCopy(err: unknown): string | null {
  const data = bodyOf(err);
  return data?.code === API_ERROR_CODES.INVOICE_WRITTEN_OFF_LOCKED
    ? writtenOffDoorCopy(data.door, data.invoiceNumber)
    : null;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "9 Dec 2026", or null for a missing or invalid date. */
function dayMonthYear(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d.getTime())) return null;
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

/** The staff banner on a written-off invoice (owner box 2): always on; the reason joins it when there is one. */
export function writtenOffBannerCopy(
  writtenOffAt: string | null | undefined,
  reason: string | null | undefined,
): string {
  const when = dayMonthYear(writtenOffAt);
  const base = `${when ? `Written off on ${when}` : "Written off"}. Its payments and credits are locked until you choose "Take write-off back" under More actions (···).`;
  const why = reason?.trim();
  return why ? `${base} Reason: ${why}` : base;
}

const GROW_DOORS = ["payment-void", "payment-delete", "bounce"];

/**
 * W-1797 owner box 1 (a): an unacknowledged void or bounce that meets a WRITTEN_OFF invoice is answered with the door, the
 * invoice number and the AMOUNT (the staff may confirm it). Returns the confirm line to ask, or null when the refusal is
 * not recoverable (another door, or no amount: a damaged ledger, or an acknowledgement already sent).
 */
export function writtenOffGrowAsk(err: unknown): string | null {
  const data = bodyOf(err);
  if (
    data?.code !== API_ERROR_CODES.INVOICE_WRITTEN_OFF_LOCKED ||
    typeof data.door !== "string" ||
    !GROW_DOORS.includes(data.door) ||
    typeof data.invoiceNumber !== "string" ||
    typeof data.amount !== "number" ||
    !Number.isFinite(data.amount)
  )
    return null;
  return writtenOffGrowConfirmCopy(data.invoiceNumber, roundMoney(data.amount));
}

/**
 * Runs `attempt(false)`. When the invoice turns out to be written off (it was written off while the page was open, or
 * before it loaded the invoice), asks the confirm line and, on yes, runs `attempt(true)` ONCE (the acknowledgement). A
 * declined confirm resolves undefined: nothing was written. Any other error, and a refusal of the acknowledged attempt,
 * is thrown for the caller's one toast.
 */
export async function withWriteOffGrowConfirm<T>(
  attempt: (ackWriteOffGrow: boolean) => Promise<T>,
  confirmLine: (line: string) => boolean,
): Promise<T | undefined> {
  try {
    return await attempt(false);
  } catch (err) {
    const line = writtenOffGrowAsk(err);
    if (!line) throw err;
    if (!confirmLine(line)) return undefined;
    return attempt(true);
  }
}
