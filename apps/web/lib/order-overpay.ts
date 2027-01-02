import { roundMoney } from "@routeflow/pricing";
import {
  API_ERROR_CODES,
  EXCESS_HOLD_SENTENCES,
  type ExcessHold,
  type PaidCutChoices,
} from "@routeflow/types";
import { fmt } from "./formatting";
import { paidCutAskOf } from "./paid-cut";

/** `409 ORDER_EDIT_WOULD_OVERPAY {invoiceId, paid, projectedTotal, excess}`: the numbers are structured fields, never parsed text. */

export interface OrderOverpayInfo {
  invoiceId: string | null;
  paid: number | null;
  projectedTotal: number | null;
  excess: number | null;
  /** W-3353: why this money can't be moved; and what the person can choose when it can. */
  heldBy?: ExcessHold;
  choices?: PaidCutChoices;
  changed?: boolean;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function body409(err: unknown, code: string): Record<string, unknown> | null {
  const res = (err as { response?: { status?: number; data?: Record<string, unknown> } } | null)
    ?.response;
  return res?.status === 409 && res.data?.code === code ? res.data : null;
}

export function parseOrderEditWouldOverpay(err: unknown): OrderOverpayInfo | null {
  const d = body409(err, API_ERROR_CODES.ORDER_EDIT_WOULD_OVERPAY);
  if (!d) return null;
  const ask = paidCutAskOf(err);
  const heldBy = String(d.heldBy);
  return {
    ...(Object.hasOwn(EXCESS_HOLD_SENTENCES, heldBy) ? { heldBy: heldBy as ExcessHold } : {}),
    ...(ask ? { choices: ask.choices, changed: ask.changed } : {}),
    invoiceId: typeof d.invoiceId === "string" ? d.invoiceId : null,
    paid: num(d.paid),
    projectedTotal: num(d.projectedTotal),
    excess: num(d.excess),
  };
}

/** Fixed copy: what happened and the next step. The server's own sentence is never shown. */
export function orderOverpayCopy(info: OrderOverpayInfo, canRecordReturn = false): string {
  if (info.heldBy) return EXCESS_HOLD_SENTENCES[info.heldBy];
  const lead =
    info.excess !== null && roundMoney(info.excess) > 0
      ? `This change would leave the customer ${fmt(roundMoney(info.excess))} overpaid on the invoice.`
      : "This change would leave the customer overpaid on the invoice.";
  const exit = canRecordReturn ? ", or Record a return for the difference" : "";
  return `${lead} Change the items so the total stays at or above what has been paid${exit}.`;
}

/** Generic copy for the central coded-error map (no number). */
export const ORDER_OVERPAY_GENERIC_COPY = orderOverpayCopy({
  invoiceId: null,
  paid: null,
  projectedTotal: null,
  excess: null,
});

/** W-2635: the server's sum, for a total that would fall below what was already credited. */
export const creditedTotalCopy = (total: number) =>
  `This invoice can't go below the ${fmt(total)} already credited on it.`;

type BelowCredit = { copy: string; href: string | null };
/** W-3624: the edit would empty an invoice. The way on is that invoice; null when it can't be told which one it is. */
export function parseOrderEditEmptiesInvoice(
  err: unknown,
  invoices: ReadonlyArray<{ id: string; status: string; invoiceNumber?: string }> = [],
): BelowCredit | null {
  const d = body409(err, API_ERROR_CODES.ORDER_EDIT_EMPTIES_INVOICE);
  if (!d) return null;
  const live = invoices.filter((i) => i.status !== "VOID");
  const inv = d.invoiceNumber
    ? live.find((i) => i.invoiceNumber === d.invoiceNumber)
    : live.length === 1
      ? live[0]
      : undefined;
  if (!inv) return null;
  return {
    href: `/invoices/${inv.id}`,
    copy: "This would leave the invoice with nothing on it. To bill nothing for this order, open the invoice and void it.",
  };
}

/** B1595: `409 ORDER_EDIT_BELOW_CREDIT` (a cut below what a credit memo or return took): fixed copy and where to go. */
export function parseOrderEditBelowCredit(err: unknown): BelowCredit | null {
  const d = body409(err, API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT);
  if (!d) return null;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);
  const [cn, inv] = [str(d.creditNoteId), str(d.invoiceId)];
  const href = cn ? `/credit-notes/${cn}` : inv ? `/invoices/${inv}` : null;
  const total = num(d.creditedTotal);
  if (total !== null) return { href, copy: creditedTotalCopy(total) };
  if (d.uncited === true) return { href, copy: ORDER_BELOW_CREDIT_UNCITED_COPY };
  const c = (d.credited ?? {}) as Record<string, unknown>;
  const [qty, amount] = [num(c.qty), num(c.amount)];
  if (d.by === "unit") {
    // B1595 M2 (R-1781): a credit note's qty sits on the line's own unit axis; a unit or pack change is refused, never converted
    const who = str(d.productName) ?? "This item";
    return {
      href,
      copy: `${who}'s unit can't change: ${cn ? "the credit memo" : "the return"} already covers it.`,
    };
  }
  if (d.by === "lowered") {
    // W-2579: a staff edit may not cut a credited line at all, so no floor figure is true
    const who = str(d.productName) ?? "This item";
    const [has, next] = cn
      ? ["a credit memo", "To take more back, give another credit memo."]
      : [
          "a return",
          "To take more back, add another return. To lower the price, give a credit memo.",
        ];
    const copy = `${who} already has ${has}, so it can't be lowered here. ${next}`;
    // the next memo or return is given from the invoice, not from the memo that already stands
    return { href: inv ? `/invoices/${inv}` : href, copy };
  }
  const low =
    d.by === "money" && amount !== null
      ? `be billed below ${fmt(amount)}`
      : d.by === "product"
        ? num((d.next as { qty?: unknown } | undefined)?.qty) === 0
          ? "be removed" // no heirs: the line was deleted, not swapped
          : "change product"
        : `go below ${qty ?? "that"}`;
  const what = cn ? "the credit memo" : "the return";
  const name = str(d.productName) ?? "This item";
  const exit = `Change it back, or ${cn ? "void" : "cancel"} ${what} first.`;
  return { href, copy: `${name} can't ${low}: ${what} already covers it. ${exit}` };
}
export const ORDER_BELOW_CREDIT_UNCITED_COPY =
  "A credit memo on this invoice isn't tied to a line, so its amounts can't be lowered. Void the credit memo first, then give it again on the right line.";
