import { INVOICE_LIST_COPY } from "./invoice-list-params";

/** The `/pdf` mutation as the invoice list uses it (`useInvoicePdf()`). */
export type InvoicePdfMutation = {
  mutateAsync: (id: string) => Promise<{ url: string } | null>;
};

export type RowPrintDeps = {
  pdf: InvoicePdfMutation;
  print: (opts: { url: string; filename: string }) => Promise<unknown>;
  toast: (message: string) => void;
  /** Called exactly once per print, however it ends: the row's spinner stops. */
  done: () => void;
};

export const PDF_STILL_GENERATING = "PDF is still generating, try again in a moment.";

/**
 * Prints one list row's invoice PDF. Every row shares one mutation, and a second `mutate()` call detaches
 * the first call's per-call callbacks (TanStack v5), so each row awaits its OWN call's promise instead
 * (R-787). A failed `/pdf` fetch toasts the list's line; a failure inside `print` is its own to report.
 */
export async function printInvoiceRow(
  inv: { id: string; invoiceNumber?: string | null },
  deps: RowPrintDeps,
): Promise<void> {
  try {
    let res: { url: string } | null;
    try {
      res = await deps.pdf.mutateAsync(inv.id);
    } catch {
      deps.toast(INVOICE_LIST_COPY.printFailed);
      return;
    }
    if (!res?.url) {
      deps.toast(PDF_STILL_GENERATING);
      return;
    }
    await deps.print({ url: res.url, filename: `${inv.invoiceNumber || "invoice"}.pdf` });
  } finally {
    deps.done();
  }
}
