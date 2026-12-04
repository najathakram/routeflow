import type { OrderEditInvoiceOutOfStep } from "@routeflow/types";
import { invoiceUpdateFromOrderHref } from "./invoice-update-link";

/**
 * B1659 (SA chair N3): the toast after an order edit saved. When the response says the invoice could not be brought along
 * (`invoiceOutOfStep`) it is never a plain success: the one ruled sentence, held longer, with an Open invoice control.
 * The control opens the invoice's update-from-order sheet when that invoice is a DRAFT (R-1544 note 4), else the invoice.
 * Without the field it is today's success toast.
 */
export const INVOICE_NOT_UPDATED_TITLE = "Saved. The invoice was not updated. Open the invoice.";

export function orderEditSavedToast(
  title: string,
  saved: OrderEditInvoiceOutOfStep | undefined,
  router: { push: (href: string) => void },
  order?: { invoices?: ReadonlyArray<{ id: string; status: string }> },
) {
  const out = saved?.invoiceOutOfStep;
  if (!out) return { title, variant: "success" as const };
  const isDraft = order?.invoices?.some((i) => i.id === out.invoiceId && i.status === "DRAFT");
  const href = isDraft ? invoiceUpdateFromOrderHref(out.invoiceId) : `/invoices/${out.invoiceId}`;
  return {
    title: INVOICE_NOT_UPDATED_TITLE,
    variant: "warning" as const,
    duration: 15000, // it asks for a next step, so it stays longer than a success
    action: { label: "Open invoice", onClick: () => router.push(href) },
  };
}
