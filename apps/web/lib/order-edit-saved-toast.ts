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
 * W-3086: a draft somebody had kept as it was, and this save brought back in step with the order, is named with its totals.
 * W-2591: and where the invoice's money went, when the edit moved any (`creditMovedWords`).
 * Without either field it is today's success toast.
 */
export const INVOICE_NOT_UPDATED_TITLE = "Saved. The invoice was not updated. Open the invoice.";

export const INVOICE_RESTATED_TITLE = "Saved. The customer still has the earlier invoice.";

export const DRAFT_FOLLOWS_TITLE = "Saved. The draft invoice follows the order again.";

export function orderEditSavedToast(
  title: string,
  saved: OrderEditInvoiceOutOfStep | undefined,
  router: { push: (href: string) => void },
  order?: { invoices?: ReadonlyArray<{ id: string; status: string }> },
) {
  const out = saved?.invoiceOutOfStep;
  const moved = creditMovedWords(saved?.invoicesRestated ?? []);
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
    title: INVOICE_NOT_UPDATED_TITLE,
    // W-2938: one draft can move while another stays; the moved ones are still named
    ...(restated?.length ? { description: restated.map(line).join(" ") } : {}),
    variant: "warning" as const,
    duration: 15000, // it asks for a next step, so it stays longer than a success
    action: { label: "Open invoice", onClick: () => router.push(href) },
  };
}
