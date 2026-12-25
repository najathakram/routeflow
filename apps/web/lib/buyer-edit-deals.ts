import * as React from "react";
import { buyerEditPrices, normalizeBoxesPieces } from "@routeflow/pricing";
import { toPromotionRules, useBuyerProducts, useBuyerPromotions } from "@/lib/api/buyer";

export interface BuyerDealRow {
  orderItemId?: string;
  productId: string;
  qty: number;
  unitPrice: number;
  unitsPerBox?: number | null;
  boxSplit?: boolean;
  priceType?: string | null;
  originalPrice?: number | null;
  unitLine?: unknown;
  stored?: { qty: number; units: number; free: number; repacked: boolean };
  /** The free units Save will write; unset until the deals and the products' categories are loaded. */
  freeNow?: number;
}

/** W-3129: the buyer edit grid's rows, each carrying the price and free units the save will write. */
export function useBuyerSavedPrices<T extends BuyerDealRow>(rows: T[]): T[] {
  const { data: promotions } = useBuyerPromotions();
  const ids = [...new Set(rows.map((r) => r.productId))];
  const { data: catalog } = useBuyerProducts(ids.length ? { ids } : { limit: 1 });
  return React.useMemo(() => {
    if (!promotions || !catalog) return rows; // the page's own figures, as before
    const category = new Map(catalog.data.map((p) => [p.id, p.category]));
    const key = (r: T) => r.orderItemId ?? r.productId;
    const saved = buyerEditPrices(
      // A Case line is never promoted (units_v1): it keeps its own figures.
      rows
        .filter((r) => !r.unitLine)
        .map((r) => ({ ...r, key: key(r), category: category.get(r.productId) ?? null })),
      toPromotionRules(promotions),
    );
    return rows.map((r) => {
      const now = saved.get(key(r));
      return now ? { ...r, unitPrice: now.unitPrice, freeNow: now.freeUnits } : r;
    });
  }, [rows, promotions, catalog]);
}
