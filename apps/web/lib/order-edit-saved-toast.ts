import type { OrderEditInvoiceOutOfStep } from "@routeflow/types";
import { creditMovedWords } from "./credit-moved-words";
import { formatMoney } from "./format";
import { invoiceUpdateFromOrderHref } from "./invoice-update-link";

/**
 * B1659 (SA chair N3): the toast after an order edit saved. When the response says the invoice could not be brought along
 * (`invoiceOutOfStep`) it is never a plain success: the one ruled sentence, held longer, with an Open invoice control.
 * The control opens the invoice's update-from-order sheet when that invoice is a DRAFT (R-1544 note 4), else the invoice.
 * W-1763: else, when the edit restated an emailed invoice (`invoicesRestated`), a warning that says the customer still
 * holds the earlier one, with Review and resend to the invoice's saved=issued prompt (nothing is sent from the edit).
 * W-3650: an issued invoice with no email on record is only named with its totals; the customer never got it.
 * W-3086: a draft that did not match the order before this save, and that the save changed, is named with its totals.
 * W-2591: and where the invoice's money went, when the edit moved any (`creditMovedWords`).
 * W-2783: another invoice's lines went back onto the order (`OTHER_INVOICE_KEPT`): its own sentence.
 * W-3803: and a new price typed beside a return that the save did not take (`typed`) is named.
 * Without either field it is today's success toast.
 */
export const INVOICE_NOT_UPDATED_TITLE = "Saved. The invoice was not updated. Open the invoice.";

export const OTHER_INVOICE_KEPT_TITLE =
  "Saved, but not every change. A payment or credit on another invoice can't move yet. Check the order.";

export const INVOICE_RESTATED_TITLE = "Saved. The customer still has the earlier invoice.";

export const INVOICE_FOLLOWS_TITLE = "Saved. The invoice changed too.";

export const DRAFT_FOLLOWS_TITLE = "Saved. The draft invoice changed too.";

type Price = { id: string; unitPrice: unknown };
type Typed = Price & { productName: string; originalUnitPrice?: number; cancelled: boolean };

/** W-3803: the lines that kept their price although a new one was typed beside a return; "" when there are none. */
function priceKept(lines: ReadonlyArray<Price> = [], typed: ReadonlyArray<Typed> = []): string {
  const kept = ({ id, unitPrice, originalUnitPrice: was, cancelled }: Typed) =>
    !cancelled &&
    unitPrice !== was &&
    lines.some((l) => l.id === id && Number(l.unitPrice) === was);
  const names = typed.filter(kept).map((t) => t.productName);
  return names.length ? `Saved, but the price stays as it was for ${names.join(", ")}.` : "";
}

/** W-3662: adds the sentence that the order moved to another customer, and leaves time to read it. */
export const withMovedNote = <T extends object>(t: T & { description?: string }, note: string) => {
  const description = [t.description, note].filter(Boolean).join(" ");
  return note ? { ...t, description, duration: 15000 } : t;
};

export function orderEditSavedToast(
  title: string,
  saved: (OrderEditInvoiceOutOfStep & { lineItems?: ReadonlyArray<Price> }) | undefined,
  router: { push: (href: string) => void },
  order?: { invoices?: ReadonlyArray<{ id: string; status: string }> },
  typed?: ReadonlyArray<Typed>,
) {
  const stays = priceKept(saved?.lineItems, typed);
  const out = saved?.invoiceOutOfStep;
  const moved = creditMovedWords(saved?.invoicesRestated ?? []);
  const restated = saved?.invoicesRestated?.filter((r) => r.totalBefore !== r.totalAfter); // the total changed
  const line = (r: NonNullable<typeof restated>[number]) =>
    `${r.invoiceNumber ?? "The invoice"} changed from ${formatMoney(r.totalBefore)} to ${formatMoney(r.totalAfter)}.`;
  if (!out && restated && restated.length > 0) {
    const issued = restated.filter((r) => r.fromStatus !== "DRAFT" && !r.emailed);
    const sent = restated.filter((r) => r.fromStatus !== "DRAFT" && r.emailed);
    const first = sent[0] ?? issued[0] ?? restated[0];
    const counted = [sent, issued].filter((g) => g.length > 1); // a count instead of a line each
    const named = restated.filter((r) => !counted.some((g) => g.includes(r)));
    const follows = issued.length > 1 ? "Saved. The invoices changed too." : INVOICE_FOLLOWS_TITLE;
    return {
      title: sent.length ? INVOICE_RESTATED_TITLE : issued.length ? follows : DRAFT_FOLLOWS_TITLE,
      description: [
        ...counted.map((g) => `${g.length} ${g === sent ? "sent" : "issued"} invoices changed.`),
        ...named.map(line),
        ...(moved ? [moved] : []),
        ...(stays ? [stays] : []),
      ].join(" "),
      variant: "warning" as const,
      duration: 15000,
      action: {
        label: sent.length ? "Review and resend" : "Open invoice",
        onClick: () =>
          router.push(`/invoices/${first.invoiceId}${sent.length ? "?saved=issued" : ""}`),
      },
    };
  }
  const variant = stays ? ("warning" as const) : ("success" as const);
  if (!out) return { title: stays || title, ...(moved ? { description: moved } : {}), variant };
  const isDraft = order?.invoices?.some((i) => i.id === out.invoiceId && i.status === "DRAFT");
  const href = isDraft ? invoiceUpdateFromOrderHref(out.invoiceId) : `/invoices/${out.invoiceId}`;
  return {
    title:
      out.reason === "OTHER_INVOICE_KEPT" ? OTHER_INVOICE_KEPT_TITLE : INVOICE_NOT_UPDATED_TITLE,
    // W-2938: one draft can move while another stays; the moved ones are still named
    description: [...(restated ?? []).map(line), ...(stays ? [stays] : [])].join(" ") || undefined,
    variant: "warning" as const,
    duration: 15000, // it asks for a next step, so it stays longer than a success
    action: { label: "Open invoice", onClick: () => router.push(href) },
  };
}
