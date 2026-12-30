import type { ListKitColumn } from "@/components/list-kit/useListKit";

/**
 * The invoices table's columns, in order (W-2863), so the business can hide them. The header test catches a new column
 * with a header word; a label without one, as `source` (the chip under the number) and `toCollect` (the chip in the
 * status cell), is added here by hand. Invoice # and Customer tell one row from the next and always show. "Moved from"
 * has no tick: it belongs to Customer.
 */
export const INVOICE_COLUMNS: readonly ListKitColumn[] = [
  { id: "date", label: "Date", hideable: true },
  { id: "number", label: "Invoice #", hideable: false },
  { id: "source", label: "From order or manual", hideable: true },
  { id: "customer", label: "Customer", hideable: false },
  { id: "sold", label: "What was sold", hideable: true },
  { id: "note", label: "Note", hideable: true },
  { id: "status", label: "Status", hideable: true },
  { id: "toCollect", label: "To collect", hideable: true },
  { id: "dueDate", label: "Due Date", hideable: true },
  { id: "total", label: "Amount", hideable: true },
  { id: "balance", label: "Balance Due", hideable: true },
];
