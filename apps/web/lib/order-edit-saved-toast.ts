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
 * W-2591: and where the invoice's money went, when the edit moved any (`creditMovedWords`).
 * W-2783: and each other invoice of the sale "Update from order" left as it was (`invoicesLeftAsIs`), with its total.
 * A draft at a new total is named there too (`changed`), and the order's total when the sheet showed another one.
 * Without any of them it is today's success toast.
 */
export const INVOICE_NOT_UPDATED_TITLE = "Saved. The invoice was not updated. Open the invoice.";

export const INVOICE_RESTATED_TITLE = "Saved. The customer still has the earlier invoice.";

export const INVOICE_LEFT_TITLE = "Saved. Not every invoice could change.";

export const INVOICE_CHANGED_TITLE = "Saved. The invoice total changed.";

export const ORDER_CHANGED_TITLE = "Saved. The order total changed.";

export function orderEditSavedToast(
  title: string,
  saved: OrderEditInvoiceOutOfStep | undefined,
  router: { push: (href: string) => void },
  order?: { invoices?: ReadonlyArray<{ id: string; status: string }> },
) {
  const out = saved?.invoiceOutOfStep;
  const moved = creditMovedWords(saved?.invoicesRestated ?? []);
  const left = saved?.invoicesLeftAsIs ?? [];
  const leftWords = left.map(
    (i) => `${i.invoiceNumber} ${i.changed ? "is now" : "stays"} at ${formatMoney(i.total)}.`,
  );
  if (saved?.orderTotalChangedTo != null)
    leftWords.push(`The order total is now ${formatMoney(saved.orderTotalChangedTo)}.`);
  const restated = saved?.invoicesRestated?.filter((r) => r.totalBefore !== r.totalAfter); // the total changed
  if (!out && restated && restated.length > 0) {
    const first = restated[0];
    return {
      title: INVOICE_RESTATED_TITLE,
      description: [
        restated.length === 1
          ? `${first.invoiceNumber ?? "The invoice"} changed from ${formatMoney(first.totalBefore)} to ${formatMoney(first.totalAfter)}.`
          : `${restated.length} sent invoices changed.`,
        ...leftWords,
        ...(moved ? [moved] : []),
      ].join(" "),
      variant: "warning" as const,
      duration: 15000,
      action: {
        label: "Review and resend",
        onClick: () => router.push(`/invoices/${first.invoiceId}?saved=issued`),
      },
    };
  }
  if (!out && leftWords.length > 0)
    return {
      title: !left.length
        ? ORDER_CHANGED_TITLE
        : left.every((i) => i.changed)
          ? INVOICE_CHANGED_TITLE
          : INVOICE_LEFT_TITLE,
      description: [...leftWords, ...(moved ? [moved] : [])].join(" "),
      variant: "warning" as const,
      duration: 15000,
      ...(left.length
        ? {
            action: {
              label: "Open invoice",
              onClick: () => router.push(`/invoices/${left[0].invoiceId}`),
            },
          }
        : {}),
    };
  if (!out) return { title, ...(moved ? { description: moved } : {}), variant: "success" as const };
  const isDraft = order?.invoices?.some((i) => i.id === out.invoiceId && i.status === "DRAFT");
  const href = isDraft ? invoiceUpdateFromOrderHref(out.invoiceId) : `/invoices/${out.invoiceId}`;
  return {
    title: INVOICE_NOT_UPDATED_TITLE,
    variant: "warning" as const,
    duration: 15000, // it asks for a next step, so it stays longer than a success
    action: { label: "Open invoice", onClick: () => router.push(href) },
  };
}
