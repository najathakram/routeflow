/**
 * W-2934: the ONE shape of "the order is saved, its invoice is not". The api adds it to the error body of a failed invoice
 * step (beside the old `code`, `message`, `orderId`); every screen reads it here and words it with the one function below.
 */
export interface SavedWithoutInvoice {
  saved: {
    orderId: string;
    orderNumber: string | null;
    /** Set when a status change did the saving. */
    status?: "delivered" | "shipped";
  };
  missing: "invoice";
}

/** The fact an API error carries, else null. */
export function savedWithoutInvoice(err: unknown): SavedWithoutInvoice | null {
  const data = (err as { response?: { data?: Partial<SavedWithoutInvoice> } } | null | undefined)
    ?.response?.data;
  return data?.missing === "invoice" && data.saved?.orderId
    ? { saved: data.saved, missing: "invoice" }
    : null;
}

/**
 * The sentence. `retry`: a screen that holds the sale's key and offers "Try again" (only there is "it won't sell twice"
 * true). `order`: the order page's own button. `ask`: the reader may not make invoices.
 */
export function savedWithoutInvoiceSentence(
  { saved }: SavedWithoutInvoice,
  next: "retry" | "order" | "ask",
): string {
  const order = saved.orderNumber ? `Order ${saved.orderNumber}` : "The order";
  const then = {
    retry:
      "Press “Try again” (it won't sell twice), or open the order and press “Generate Invoice (full order)”.",
    order: "Open the order and press “Generate Invoice (full order)”.",
    ask: "Ask someone who can make invoices.",
  }[next];
  return `${order} is ${saved.status ?? "saved"}. Its invoice isn't there yet. ${then}`;
}
