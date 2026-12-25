import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { rescaleBogoFreeUnits, type PromotionRule } from "@routeflow/pricing";
import { promotionsOn } from "@routeflow/types";
import { apiClient } from "@/lib/api-client";
import type { OrderItem } from "@/lib/api/orders";
import type { Promotion } from "@/lib/api/promotions";
import { useTenantFeatures } from "@/lib/tenant-features";
import { boxedDtoFields, type EditItemState } from "./order-line-edit";

function running(all: Promotion[]): PromotionRule[] {
  const now = Date.now();
  return all
    .filter((p) => p.isActive && Date.parse(p.startsAt) <= now && Date.parse(p.endsAt) >= now)
    .map((p) => ({
      ...p,
      value: Number(p.value),
      productIds: (p.products ?? []).map((x) => x.productId),
    }));
}

/**
 * W-3129: the edited rows as shown, each carrying the free boxes a staff Save will write (the save's own
 * `rescaleBogoFreeUnits`, by today's deals). A product on several lines shares its deal in the save's settle and is
 * left on the page's own figure, as is everything until the deals are loaded, and for a person who may not read
 * them (GET /promotions needs PRICING). `onChange` drops the display field.
 */
export function useSavedFreeUnits(
  items: EditItemState[],
  lines: ReadonlyArray<OrderItem>,
  isEditing: boolean,
  setItems: (items: EditItemState[]) => void,
) {
  const live = lines.filter((l) => l.status !== "CANCELLED");
  const { data: features } = useTenantFeatures();
  const { data: promotions } = useQuery<Promotion[]>({
    queryKey: ["promotions"],
    queryFn: () => apiClient.get("/promotions").then((r) => r.data),
    enabled: isEditing && live.some((l) => Number(l.promoFreeUnits ?? 0) > 0),
  });
  const shown = React.useMemo(() => {
    const several = (list: ReadonlyArray<{ productId?: string | null }>, id: string) =>
      list.filter((l) => l.productId === id).length > 1;
    return items.map((it) => {
      const line = live.find((l) => l.id === it.id);
      const storedFree = Number(line?.promoFreeUnits ?? 0);
      if (!line || !it.productId || storedFree <= 0) return it;
      if (it.unitLabel || it.substituteProductId) return it;
      if (several(items, it.productId) || several(live, it.productId)) return it;
      // A new price takes the free boxes with it, whatever the deals.
      if (Math.abs(it.unitPrice - Number(line.unitPrice)) >= 0.005) return { ...it, freeNow: 0 };
      const units = boxedDtoFields(it).boxes ?? it.qty;
      const stored = Number(line.boxes ?? line.qty);
      if (!features || !promotions || (units === stored && it.qty === Number(line.qty))) return it;
      const freeNow = rescaleBogoFreeUnits({
        // The save's own list: none when the business has promotions off, else those running now.
        promos: promotionsOn(features.modes?.promotions) ? running(promotions) : [],
        productId: it.productId,
        category: it.category ?? null,
        unitPrice: it.unitPrice,
        storedFreeUnits: storedFree,
        oldUnits: stored,
        newUnits: units,
      });
      return { ...it, freeNow };
    });
  }, [items, lines, features, promotions]); // eslint-disable-line react-hooks/exhaustive-deps
  const onChange = (next: EditItemState[]) => setItems(next.map(({ freeNow: _, ...it }) => it));
  return [shown, onChange] as const;
}
