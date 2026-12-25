/**
 * W-2934: the ONE shape of "the order is saved, its invoice step did not finish". The api adds it to the error body
 * (beside the old `code`, `message`, `orderId`); every screen reads it here and words it with the one function below.
 */
export interface SavedWithoutInvoice {
  saved: {
    orderId: string;
    orderNumber: string | null;
    /** A status change did the saving, or the order was saved as a draft. */
    status?: "delivered" | "shipped" | "draft";
  };
  /** What the api found when it looked: no invoice, `invoices` bill a part or all of it, or the look failed. */
  missing: "invoice" | "rest" | "nothing" | "unchecked";
  invoices?: Array<{ id: string; number: string }>;
}

/** The fact an API error carries, else null. */
export function savedWithoutInvoice(err: unknown): SavedWithoutInvoice | null {
  const data = (err as { response?: { data?: Partial<SavedWithoutInvoice> } } | null | undefined)
    ?.response?.data;
  return data?.missing && data.saved?.orderId
    ? { saved: data.saved, missing: data.missing, invoices: data.invoices }
    : null;
}

/** The sentence. `retry`: a sale screen, which holds the sale's key and offers "Try again". */
export function savedWithoutInvoiceSentence(
  { saved, missing, invoices = [] }: SavedWithoutInvoice,
  retry: boolean,
): string {
  const order = saved.orderNumber ? `Order ${saved.orderNumber}` : "The order";
  const draft = saved.status === "draft";
  const head = `${order} is ${draft ? "saved as a draft" : (saved.status ?? "saved")}.`;
  const again = "Press “Try again”";
  const once = "(it won't sell twice)";
  const ask = "or ask someone who can make invoices";
  const numbers = invoices.map((i) => i.number).join(" and ");
  const many = invoices.length > 1;
  if (missing === "unchecked") return `${head} Check the order for its invoice.`;
  if (missing === "nothing") {
    const finish = retry ? ` ${again} to finish ${once}.` : "";
    return `${head} Its ${many ? "invoices are" : "invoice is"} ${numbers}.${finish}`;
  }
  if (missing === "rest") {
    const cover = many ? `Invoices ${numbers} cover` : `Invoice ${numbers} covers`;
    const then = retry
      ? `${again} to bill the rest ${once}.`
      : `Bill the rest on the order, ${ask}.`;
    return `${head} ${cover} part of it; the rest isn't billed yet. ${then}`;
  }
  const button = "“Generate Invoice (full order)”";
  const then = draft
    ? retry
      ? `${again} ${once}, or open the draft.`
      : "Open the draft."
    : retry
      ? `${again} ${once}, or open the order and press ${button}, ${ask}.`
      : `Press ${button} on the order, ${ask}.`;
  return `${head} Its invoice isn't there yet. ${then}`;
}
