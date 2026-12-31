import type { ListKitColumn } from "@/components/list-kit/useListKit";

/**
 * The customers table's columns, in order (W-2863). Every header word is here: a new column or label goes in this list,
 * so the business can hide it. Name and Business name tell one row from the next and always show. Marks without a tick:
 * the regulated shield sits in Business name (always shown); "Removed" goes with Status, as the Show removed view
 * already says it.
 */
export const CUSTOMER_COLUMNS: readonly ListKitColumn[] = [
  { id: "contactName", label: "Name", hideable: false },
  { id: "businessName", label: "Business name", hideable: false },
  { id: "customerNumber", label: "Customer number", hideable: true },
  { id: "email", label: "Email", hideable: true },
  { id: "phone", label: "Phone", hideable: true },
  { id: "receivables", label: "Open balance", hideable: true },
  { id: "credits", label: "Credit", hideable: true },
  { id: "tags", label: "Tags", hideable: true },
  { id: "status", label: "Status", hideable: true },
];
