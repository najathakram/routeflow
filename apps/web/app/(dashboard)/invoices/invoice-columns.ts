import type { ListKitColumn } from "@/components/list-kit/useListKit";

/**
 * The invoices table's columns, in order (W-2863). Every header word is here: a new column or label goes in this list,
 * so the business can hide it. `source` (the chip under the number) and `toCollect` (the chip in the status cell) are
 * labels without a header. Invoice # and Customer tell one row from the next and always show.
 */
export const INVOICE_COLUMNS: readonly ListKitColumn[] = [
  { id: "date", label: "Date", hideable: true },
  { id: "number", label: "Invoice #", hideable: false },
  { id: "source", label: "From order or manual", hideable: true },
  { id: "customer", label: "Customer", hideable: false },
  { id: "status", label: "Status", hideable: true },
  { id: "toCollect", label: "To collect", hideable: true },
  { id: "dueDate", label: "Due Date", hideable: true },
  { id: "total", label: "Amount", hideable: true },
  { id: "balance", label: "Balance Due", hideable: true },
];
