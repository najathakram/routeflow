/**
 * W-2934: the ONE shape of "the order is saved, its invoice step did not finish". The api adds it to the error body
 * (beside the old `code`, `message`, `orderId`); every screen reads it here and words it with the one function below.
 */
export interface SavedWithoutInvoice {
  saved: {
    orderId: string;
    orderNumber: string | null;
    /** Set when a status change did the saving. */
    status?: "delivered" | "shipped";
  };
  /** "invoice": none yet. Somebody else made `invoice` meanwhile: "nothing" is left to bill, or the "rest" is. */
  missing: "invoice" | "rest" | "nothing";
  invoice?: { id: string; number: string };
}

/** The fact an API error carries, else null. */
export function savedWithoutInvoice(err: unknown): SavedWithoutInvoice | null {
  const data = (err as { response?: { data?: Partial<SavedWithoutInvoice> } } | null | undefined)
    ?.response?.data;
  return data?.missing && data.saved?.orderId
    ? { saved: data.saved, missing: data.missing, invoice: data.invoice }
    : null;
}

/**
 * The sentence. `retry`: a screen that holds the sale's key and offers "Try again" (only there is "it won't sell twice"
 * true). `order`: the order page's own button. `ask` and `retryAsk`: the same two for a reader who may not make invoices.
 */
export function savedWithoutInvoiceSentence(
  { saved, missing, invoice }: SavedWithoutInvoice,
  next: "retry" | "order" | "ask" | "retryAsk",
): string {
  const order = saved.orderNumber ? `Order ${saved.orderNumber}` : "The order";
  const head = `${order} is ${saved.status ?? "saved"}.`;
  const retry = next === "retry" || next === "retryAsk";
  const again = "Press “Try again”";
  if (missing === "nothing") {
    const finish = retry ? ` ${again} to finish (it won't sell twice).` : "";
    return `${head} Its invoice is ${invoice?.number}.${finish}`;
  }
  if (missing === "rest") {
    const then = retry
      ? `${again} to bill the rest (it won't sell twice).`
      : next === "order"
        ? "Open the order to bill the rest."
        : "Ask someone who can make invoices.";
    return `${head} Invoice ${invoice?.number} covers part of it; the rest isn't billed yet. ${then}`;
  }
  const then = {
    retry: `${again} (it won't sell twice), or open the order and press “Generate Invoice (full order)”.`,
    retryAsk: `${again} (it won't sell twice), or ask someone who can make invoices.`,
    order: "Open the order and press “Generate Invoice (full order)”.",
    ask: "Ask someone who can make invoices.",
  }[next];
  return `${head} Its invoice isn't there yet. ${then}`;
}
