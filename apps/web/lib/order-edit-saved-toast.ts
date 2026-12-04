import type { OrderEditInvoiceOutOfStep } from "@routeflow/types";

/**
 * B1659 (SA chair N3): the toast after an order edit saved. When the response says the invoice could not be brought along
 * (`invoiceOutOfStep`) it is never a plain success: the one ruled sentence, held longer, with an Open invoice control.
 * Without the field it is today's success toast.
 */
export const INVOICE_NOT_UPDATED_TITLE = "Saved. The invoice was not updated. Open the invoice.";

export function orderEditSavedToast(
  title: string,
  saved: OrderEditInvoiceOutOfStep | undefined,
  router: { push: (href: string) => void },
) {
  const out = saved?.invoiceOutOfStep;
  if (!out) return { title, variant: "success" as const };
  return {
    title: INVOICE_NOT_UPDATED_TITLE,
    variant: "warning" as const,
    duration: 15000, // it asks for a next step, so it stays longer than a success
    action: { label: "Open invoice", onClick: () => router.push(`/invoices/${out.invoiceId}`) },
  };
}
