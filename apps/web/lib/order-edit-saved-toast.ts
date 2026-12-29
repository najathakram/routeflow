import type { OrderEditInvoiceOutOfStep } from "@routeflow/types";
import { creditMovedWords } from "./credit-moved-words";
import { formatMoney } from "./format";
import { invoiceUpdateFromOrderHref } from "./invoice-update-link";

/**
 * B1659 (SA chair N3): the toast after an order edit saved. When the response says the invoice could not be brought along
 * (`invoiceOutOfStep`) it is never a plain success: the one ruled sentence, held longer, with an Open invoice control.
 * The control opens the invoice's update-from-order sheet when that invoice is a DRAFT (R-1544 note 4), else the invoice.
 * W-1763: else, when the edit restated a sent or paid invoice (`invoicesRestated`), a warning that says the customer still
 * holds the earlier one, with Review and resend to the invoice's saved=issued prompt (nothing is sent from the edit).
 * W-3086: a draft that did not match the order before this save, and that the save changed, is named with its totals.
 * W-2591: and where the invoice's money went, when the edit moved any (`creditMovedWords`).
 * W-2783: another invoice's lines went back onto the order (`OTHER_INVOICE_KEPT`): its own sentence.
 * Without either field it is today's success toast.
 */
export const INVOICE_NOT_UPDATED_TITLE = "Saved. The invoice was not updated. Open the invoice.";

export const OTHER_INVOICE_KEPT_TITLE =
  "Saved, but not every change. A payment or credit on another invoice can't move yet. Check the order.";

export const INVOICE_RESTATED_TITLE = "Saved. The customer still has the earlier invoice.";

export const DRAFT_FOLLOWS_TITLE = "Saved. The draft invoice changed too.";

export function orderEditSavedToast(
  title: string,
  saved: (OrderEditInvoiceOutOfStep & { notice?: string }) | undefined,
  router: { push: (href: string) => void },
  order?: { invoices?: ReadonlyArray<{ id: string; status: string }> },
) {
  const out = saved?.invoiceOutOfStep;
  const credited = creditMovedWords(saved?.invoicesRestated ?? []);
  const moved = [credited, saved?.notice].filter(Boolean).join(" "); // W-3647: and a line discount that gave way
  const restated = saved?.invoicesRestated?.filter((r) => r.totalBefore !== r.totalAfter); // the total changed
  const line = (r: NonNullable<typeof restated>[number]) =>
    `${r.invoiceNumber ?? "The invoice"} changed from ${formatMoney(r.totalBefore)} to ${formatMoney(r.totalAfter)}.`;
  if (!out && restated && restated.length > 0) {
    const sent = restated.filter((r) => r.fromStatus !== "DRAFT");
    const first = sent[0] ?? restated[0];
    const named = sent.length > 1 ? restated.filter((r) => r.fromStatus === "DRAFT") : restated;
    return {
      title: sent.length ? INVOICE_RESTATED_TITLE : DRAFT_FOLLOWS_TITLE,
      description: [
        ...(sent.length > 1 ? [`${sent.length} sent invoices changed.`] : []),
        ...named.map(line),
        ...(moved ? [moved] : []),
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
  if (!out) return { title, ...(moved ? { description: moved } : {}), variant: "success" as const };
  const isDraft = order?.invoices?.some((i) => i.id === out.invoiceId && i.status === "DRAFT");
  const href = isDraft ? invoiceUpdateFromOrderHref(out.invoiceId) : `/invoices/${out.invoiceId}`;
  return {
    title:
      out.reason === "OTHER_INVOICE_KEPT" ? OTHER_INVOICE_KEPT_TITLE : INVOICE_NOT_UPDATED_TITLE,
    // W-2938: one draft can move while another stays; the moved ones are still named
    description: restated?.length ? restated.map(line).join(" ") : undefined,
    variant: "warning" as const,
    duration: 15000, // it asks for a next step, so it stays longer than a success
    action: { label: "Open invoice", onClick: () => router.push(href) },
  };
}
