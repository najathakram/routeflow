import { API_ERROR_CODES } from "@routeflow/types";
import { formatMoney } from "@/lib/format";

/**
 * B1058 (SA-683, B980): the two structured refusals of the bulk price adjustment (ALL_CUSTOMER_SINCE), as FIXED
 * copy for the invoice page. Every sentence below is built from the body's STRUCTURED fields (counts, invoice
 * numbers, cents), never from `body.message`. `null` for anything else, which keeps the page's existing error path.
 *
 *   - 409 PRICE_ADJUSTMENT_PARTIAL: the run stopped after >= 1 invoice committed. `committed` is true: whatever
 *     the page holds for invoices is stale until it is invalidated.
 *   - 400 PRICE_ADJUSTMENT_OVERPAYS: the pre-flight found invoices the change would leave overpaid; nothing was
 *     written (`committed` false).
 * Body shapes: `PriceAdjustmentPartialBody` / `PriceAdjustmentOverpaysBody` in `@routeflow/types`.
 *
 * W-3095: a refusal made before any write also carries `cannotChange` / `canChange`
 * (`PriceAdjustmentCannotChangeFields`). While some invoices can still change, it becomes a list plus an `offer`.
 */
export interface PriceAdjustmentFailure {
  title: string;
  lines: string[];
  committed: boolean;
  /** W-3095: the ids to leave out and how many invoices then change; `credit`: one is over the credit limit. */
  offer?: { leaveOut: string[]; canChange: number; credit: boolean };
}

/** An invoice number from a structured field: shown only when it looks like one (the server sends tenant text). */
const INVOICE_NUMBER = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$/;
const numberOf = (n: unknown): string | null =>
  typeof n === "string" && INVOICE_NUMBER.test(n) ? n : null;
const usd = (n: unknown): string | null =>
  typeof n === "number" && Number.isFinite(n) && n > 0 ? `$${n.toFixed(2)}` : null;
const countOf = (a: unknown): number => (Array.isArray(a) ? a.length : 0);
const invoices = (n: number, verb: string): string =>
  `${n} ${n === 1 ? "invoice" : "invoices"} ${n === 1 ? "was" : "were"} ${verb}`;

const MAX_ROWS = 20;

function partial(data: Record<string, any>): PriceAdjustmentFailure {
  const lines = [`${invoices(countOf(data.applied), "updated")}.`];
  const who = numberOf(data.refused?.invoiceNumber) ?? "One invoice";
  const refusedCode = data.refused?.code;
  if (data.refused) {
    lines.push(
      refusedCode === API_ERROR_CODES.PRICE_ADJUSTMENT_OVERPAYS
        ? `${who} would now be overpaid, so it was not updated. Issue a credit memo instead.`
        : refusedCode === API_ERROR_CODES.INVOICE_CHANGED_CONCURRENTLY
          ? `${who} changed while saving and was not updated.`
          : refusedCode === API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED // C-2b: the in-tx credit backstop
            ? `${who} would take the customer over their credit limit, so it was not updated.`
            : `${who} could not be updated.`,
    );
  }
  if (data.syncFailed) {
    const syncWho = numberOf(data.syncFailed.invoiceNumber) ?? "One invoice";
    lines.push(
      `${syncWho} was updated, but its follow-up sync did not finish, so its order totals and commissions may be out of date. Check its order.`,
    );
  }
  const skipped = countOf(data.skipped);
  if (skipped > 0) lines.push(`${invoices(skipped, "not attempted")}.`);
  // W-2012: a stop on the invoice you are on leaves nothing for a repeat to change.
  lines.push(
    data.canRepeat === false
      ? data.refused || skipped > 0
        ? "Review it. To finish the rest, open an invoice that still has the old price and make the same change there."
        : "Review it. Applying the change again will not finish it."
      : "Review them, then apply the change again to finish the rest.",
  );
  return { title: "Prices partly updated", lines, committed: true };
}

/** W-3095: why one invoice can't take the new price, from its code (never the server's words). */
function reason(r: any): string {
  const who = numberOf(r?.invoiceNumber) ?? "An invoice";
  switch (r?.code) {
    case API_ERROR_CODES.PRICE_ADJUSTMENT_OVERPAYS: {
      const amount = usd(r.overpaidBy);
      return `${who} would be overpaid${amount ? ` by ${amount}` : ""}`;
    }
    case API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED:
      return `${who} would take the customer over their credit limit`;
    case API_ERROR_CODES.FILED_PERIOD_LOCKED:
    case API_ERROR_CODES.LEDGER_PERIOD_LOCKED:
      return `${who} is in a filed period`;
    case API_ERROR_CODES.INVOICE_TAX_STATE_STALE:
      return `${who} has tax that can't be safely recalculated`;
    case API_ERROR_CODES.MONEY_INVARIANT:
      return `${who} has an amount, here or on its order, that doesn't work with this change`;
    default:
      return `${who} could not be updated`;
  }
}

/** W-3095: what to do instead, once per kind; no entry: try the invoice on its own, which says it. */
const INSTEAD: Record<string, string | undefined> = {
  [API_ERROR_CODES.PRICE_ADJUSTMENT_OVERPAYS]:
    "For an overpaid invoice, issue a credit memo instead.",
  [API_ERROR_CODES.FILED_PERIOD_LOCKED]:
    "For a filed period, record a return or a credit memo instead.",
  [API_ERROR_CODES.LEDGER_PERIOD_LOCKED]:
    "For a filed period, record a return or a credit memo instead.",
};

function cannotChange(data: Record<string, any>): PriceAdjustmentFailure | null {
  const rows: any[] = Array.isArray(data.cannotChange) ? data.cannotChange : [];
  const leaveOut = rows.map((r) => r?.invoiceId).filter((id) => typeof id === "string");
  if (!(data.canChange > 0) || rows.length === 0 || leaveOut.length !== rows.length) return null;
  const lines = [
    `Nothing was changed. ${rows.length === 1 ? "1 invoice" : `${rows.length} invoices`} can't take the new price.`,
    ...rows.slice(0, MAX_ROWS).map(reason),
  ];
  if (rows.length > MAX_ROWS) lines.push(`and ${rows.length - MAX_ROWS} more`);
  const others = rows.filter((r) => r.code !== API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED);
  const advice = others.map(
    (r) =>
      INSTEAD[r.code] ??
      "If an invoice has no advice here, open it and change its price there. You'll see what to do.",
  );
  lines.push(...new Set(advice));
  if (typeof data.limit === "number" && typeof data.exposure === "number")
    lines.push(
      `The customer's credit limit is ${formatMoney(data.limit)}. With the whole change they would be at ${formatMoney(data.exposure)}.`,
    );
  const credit = rows.some((r) => r.code === API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED);
  return {
    title: "Prices not changed",
    lines,
    committed: false,
    offer: { leaveOut, canChange: data.canChange, credit },
  };
}

function overpays(data: Record<string, any>): PriceAdjustmentFailure {
  const rows: unknown[] = Array.isArray(data.overpaid) ? data.overpaid : [];
  const credit = "Issue a credit memo instead.";
  const title = "Prices not changed";
  // SINGLE scope (and a bulk first-invoice race) carries exactly one entry; an old or odd body may carry none.
  // Never "0 invoices": with nothing to name, say so in one safe sentence.
  if (rows.length === 0) {
    return {
      title,
      lines: ["This change would leave an invoice overpaid, so nothing was updated.", credit],
      committed: false,
    };
  }
  const row = (r: any, noun: string): string => {
    const num = numberOf(r?.invoiceNumber);
    const who = num ? (noun ? `${noun} ${num}` : num) : "An invoice";
    const amount = usd(r?.overpaidBy);
    return `${who} would be overpaid${amount ? ` by ${amount}` : ""}`;
  };
  if (rows.length === 1) {
    return {
      title,
      lines: [`${row(rows[0], "Invoice")}, so nothing was updated.`, credit],
      committed: false,
    };
  }
  const shown = rows.slice(0, MAX_ROWS).map((r) => row(r, ""));
  if (rows.length > MAX_ROWS) shown.push(`and ${rows.length - MAX_ROWS} more`);
  return {
    title,
    lines: [
      `This change would leave ${rows.length} invoices overpaid, so nothing was updated.`,
      ...shown,
      "Issue a credit memo on each of them instead.",
    ],
    committed: false,
  };
}

export function priceAdjustmentFailure(err: unknown): PriceAdjustmentFailure | null {
  const response = (err as { response?: { status?: number; data?: unknown } } | null)?.response;
  const data = response?.data;
  if (!data || typeof data !== "object") return null;
  const code = (data as { code?: unknown }).code;
  if (response?.status === 409 && code === API_ERROR_CODES.PRICE_ADJUSTMENT_PARTIAL)
    return partial(data as Record<string, any>);
  const offered = cannotChange(data as Record<string, any>);
  if (offered) return offered;
  if (response?.status === 400 && code === API_ERROR_CODES.PRICE_ADJUSTMENT_OVERPAYS)
    return overpays(data as Record<string, any>);
  return null;
}
