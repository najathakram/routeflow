import type { QueryClient } from "@tanstack/react-query";

/** Invalidate every query whose data depends on the set of products. */
export function invalidateProductSet(qc: QueryClient) {
  qc.invalidateQueries({ queryKey: ["products"] });
  // Inventory overview + valuation are derived from products but keyed
  // separately — refresh them so a newly created/deleted product shows up
  // in the stock table, valuation card, and modal pickers immediately.
  qc.invalidateQueries({ queryKey: ["inventory"] });
}
