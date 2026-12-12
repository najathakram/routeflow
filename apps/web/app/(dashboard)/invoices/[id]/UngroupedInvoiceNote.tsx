import { useQuery } from "@tanstack/react-query";
import { apiClient } from "@/lib/api-client";

/**
 * W-1485 PR-4 (R10): staff only. While "Group lines by category" is on, an invoice created before it was turned on
 * (lineGrouping null) says why it is not grouped. A failed read shows nothing (the note is a courtesy, never a gate).
 * Own read, not useInvoiceSettings: the page's tests mock that module, and only staff may read /settings/invoice.
 */
export function UngroupedInvoiceNote() {
  const { data } = useQuery<{ showCategorySections?: boolean }>({
    queryKey: ["invoice-settings"],
    queryFn: () => apiClient.get("/settings/invoice").then((r) => r.data),
  });
  if (data?.showCategorySections !== true) return null;
  return (
    <p data-testid="ungrouped-invoice-note" className="text-sm text-navy/70">
      This invoice was created before grouping was turned on and stays as it was.
    </p>
  );
}
