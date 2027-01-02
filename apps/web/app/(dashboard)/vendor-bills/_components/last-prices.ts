import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import type { LastBilledPrice } from "@routeflow/types";
import { apiClient } from "@/lib/api-client";
import { withLastPrice } from "@/lib/bill-case-prefill";
import type { LineItemRow } from "./bill-line";
import type { KeptBill } from "./kept-bill";

/** What a bill was sent or closed with, by supplier and product. Empty: no last price was used. */
export type HeldPrices = Record<string, LastBilledPrice[]>;
const keyOf = (supplierId: string, productId: string) => `${supplierId} ${productId}`;

/**
 * W-3053: this supplier's last prices on a New bill. What was sent, or closed, comes back with the same figures: held
 * prices count before the read. `off`: an order is linked. No read yet, or a failed one: no prices, and Create never waits.
 */
export function useLastPrices(
  supplierId: string,
  rows: LineItemRow[],
  products: any[],
  off: boolean,
) {
  const { data } = useQuery<LastBilledPrice[]>({
    // Not under ["vendor-bills"]: a save refreshes that one, and the window would wait for it.
    queryKey: ["last-bill-prices", supplierId],
    queryFn: async () => {
      const res = await apiClient.get("/vendor-bills/last-prices", { params: { supplierId } });
      return Array.isArray(res.data) ? res.data : [];
    },
    enabled: !!supplierId && !off,
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const held = React.useRef<HeldPrices>({});
  const productOf = (id: string) => products.find((p) => p.id === id);
  const pricesOf = (id: string) =>
    held.current[keyOf(supplierId, id)] ?? data?.filter((p) => p.productId === id);
  const withLast = (row: LineItemRow) =>
    off ? row : withLastPrice(row, pricesOf(row.productId) ?? [], productOf(row.productId));
  /** For the kept copy. `sent`: a read or a product still out is held as "none", because none was used. */
  const keep = (sent?: boolean) => {
    const all = { ...held.current };
    for (const { productId: id } of rows) {
      const used = !sent || productOf(id) ? pricesOf(id) : held.current[keyOf(supplierId, id)];
      if (id && (used || sent)) all[keyOf(supplierId, id)] = used ?? [];
    }
    return all;
  };
  return {
    shown: rows.map(withLast),
    isLast: (row: LineItemRow) => withLast(row) !== row,
    keep,
    hold: () => void (held.current = keep(true)),
    /** A bill opened: as it was kept, or new (null). A copy sent before W-3053 used no last price. */
    restore: (was: KeptBill | null) => {
      const none = was?.sentAt
        ? was.lines.map((r) => [keyOf(was.supplierId, r.productId), []])
        : [];
      held.current = was?.held ?? Object.fromEntries(none);
    },
  };
}
