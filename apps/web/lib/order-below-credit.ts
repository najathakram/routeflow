import { API_ERROR_CODES } from "@routeflow/types";

/**
 * B1595: `409 ORDER_EDIT_BELOW_CREDIT` = an order edit would cut an invoice line below what a credit note or return
 * already took. The figures are structured fields, never parsed text; the server's sentence is never shown.
 */
export interface OrderBelowCreditInfo {
  invoiceId: string | null;
  creditNoteId: string | null;
  productName: string | null;
  /** The lowest the line can go: what was already credited plus returned. */
  floorQty: number | null;
  uncited: boolean;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);

export function parseOrderEditBelowCredit(err: unknown): OrderBelowCreditInfo | null {
  const res = (err as { response?: { status?: number; data?: Record<string, unknown> } } | null)
    ?.response;
  if (res?.status !== 409 || res.data?.code !== API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT)
    return null;
  const d = res.data;
  const credited = d.credited as { qty?: unknown } | undefined;
  return {
    invoiceId: str(d.invoiceId),
    creditNoteId: str(d.creditNoteId),
    productName: str(d.productName),
    floorQty: num(credited?.qty),
    uncited: d.uncited === true,
  };
}

/** Fixed copy: which line, the lowest it can go, and the next step. */
export function orderBelowCreditCopy(info: OrderBelowCreditInfo): string {
  if (info.uncited)
    return "This invoice has a credit note that isn't tied to a line, so its amounts can't be lowered. Fix or void the credit note first.";
  const name = info.productName ?? "This item";
  const floor = info.floorQty !== null ? ` below ${info.floorQty}` : " that low";
  return `${name} can't go${floor}: a credit note or return already covers that much. Keep it at or above that, or void the credit note first.`;
}

/** Where the notice's button goes: the credit note itself, or the invoice that holds it. */
export const orderBelowCreditHref = (info: OrderBelowCreditInfo): string | null =>
  info.creditNoteId
    ? `/credit-notes/${info.creditNoteId}`
    : info.invoiceId
      ? `/invoices/${info.invoiceId}`
      : null;

/** Generic copy for the central coded-error map (no line). */
export const ORDER_BELOW_CREDIT_GENERIC_COPY = orderBelowCreditCopy({
  invoiceId: null,
  creditNoteId: null,
  productName: null,
  floorQty: null,
  uncited: false,
});
