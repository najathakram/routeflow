import type { ListKitColumn } from "@/components/list-kit/useListKit";

/**
 * The orders table's columns, in order (W-2863). Every header word is here: a new column goes in this list, so the
 * business can hide it. Order # and Customer tell one row from the next and always show. `shipped` and `changes` are
 * the two chips beside the status, without a header. The urgent triangle has no tick: it says why an order stands on top.
 */
export const ORDER_COLUMNS: readonly ListKitColumn[] = [
  { id: "number", label: "Order #", hideable: false },
  { id: "customer", label: "Customer", hideable: false },
  { id: "items", label: "Items", hideable: true },
  { id: "total", label: "Total", hideable: true },
  { id: "status", label: "Status", hideable: true },
  { id: "shipped", label: "Shipped", hideable: true },
  { id: "changes", label: "Change requests", hideable: true },
  { id: "deliveryDate", label: "Delivery date", hideable: true },
  { id: "created", label: "Created", hideable: true },
];
