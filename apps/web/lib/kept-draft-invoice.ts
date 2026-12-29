import { savedWithoutInvoice, savedWithoutInvoiceSentence } from "@routeflow/types";
import { parseCreditLimitError } from "@/lib/api/credit-limit";

/**
 * Row 466 ("the record lies"): create-and-send commits the draft first, then sends. When the send
 * step fails the API still answers with an error, but its body carries the committed draft's
 * `invoiceId` (for the sale path, `orderId` too). A client that reads that id opens the kept draft
 * instead of showing a plain failure, so a retry can never create a duplicate.
 *
 * Reads the id from ANY error body, not only EMAIL_SEND_FAILED. It never reads the server's message.
 */
export function keptDraftInvoiceId(err: unknown): string | null {
  const data = (err as { response?: { data?: { invoiceId?: unknown; code?: unknown } } } | null)
    ?.response?.data;
  // A request-validation refusal happens BEFORE anything is committed, so an `invoiceId` riding on one is not a
  // kept draft (row 448's control: only a failure AFTER the draft was created names it).
  if (data?.code === "VALIDATION_FAILED") return null;
  const id = data?.invoiceId;
  return typeof id === "string" && id.length > 0 ? id : null;
}

/** Fixed copy (B980): the invoice exists, it just was not sent. */
export const KEPT_DRAFT_TOAST = {
  title: "Saved as a draft, not issued",
  description: "The invoice was saved but couldn't be issued. Open it to issue it.",
} as const;

/**
 * C-2: the kept-draft toast for a send that failed. A send refused for credit (409 CREDIT_LIMIT_EXCEEDED) says so with
 * the fixed credit sentence (B986: built from the body's figures, never its text); any other failure keeps the plain copy.
 */
export function keptDraftToast(err: unknown): { title: string; description: string } {
  const credit = parseCreditLimitError(err);
  return credit ? { title: KEPT_DRAFT_TOAST.title, description: credit.message } : KEPT_DRAFT_TOAST;
}

/**
 * createSale commits the ORDER, then builds its invoice. When the invoice step fails the body carries
 * `orderId` (and `invoiceId` too if the invoice was created and only its send failed). The page opens
 * the invoice when there is one (keptDraftInvoiceId), else this order, never a second sale.
 */
export function keptOrderId(err: unknown): string | null {
  const id = (err as { response?: { data?: { orderId?: unknown } } } | null)?.response?.data
    ?.orderId;
  return typeof id === "string" && id.length > 0 ? id : null;
}

/**
 * Where to send the clerk when a sale call (POST /orders/sell or /orders/counter-sale) failed AFTER it
 * committed: the invoice when the body carries one, else the order. Null when nothing was committed.
 */
export function keptSaleHref(err: unknown): string | null {
  const invoiceId = keptDraftInvoiceId(err);
  if (invoiceId) return `/invoices/${invoiceId}`;
  const orderId = keptOrderId(err);
  return orderId ? `/orders/${orderId}` : null;
}

/** W-2934: the sale's order moved on since it was rung. The api names it under `recorded` (no retry finishes it). */
export function recordedSale(err: unknown): { orderId: string; orderNumber: string | null } | null {
  const data = (err as { response?: { data?: { recorded?: { orderId?: string } } } } | null)
    ?.response?.data;
  return data?.recorded?.orderId
    ? (data.recorded as { orderId: string; orderNumber: string | null })
    : null;
}

/** The counter's banner for a sale that failed after it committed: the link, and W-2934's sentence when it is proven. */
export function keptSale(err: unknown): { href: string | null; sentence: string | null } {
  const moved = recordedSale(err);
  if (moved)
    return {
      href: `/orders/${moved.orderId}`,
      sentence: `The sale was recorded${moved.orderNumber ? ` as order ${moved.orderNumber}` : ""}. Open the order to check it.`,
    };
  const fact = savedWithoutInvoice(err);
  return {
    href: keptSaleHref(err),
    sentence: fact ? savedWithoutInvoiceSentence(fact, true) : null,
  };
}
