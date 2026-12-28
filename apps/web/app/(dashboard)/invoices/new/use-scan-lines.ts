import * as React from "react";
import { customerTierFor } from "@routeflow/pricing";
import { catalogPricing } from "./invoice-catalog-price";
import type { LineItemState } from "./_components/use-sale-submit";

/**
 * A customer switch re-suggests ONLY pack lines picked here whose price the operator has not typed, once the new customer's
 * prices are confirmed (the gate is open); a typed price, a unit line and a restored line keep theirs.
 */
export function useScanLines(o: {
  customer: { id: string; pricingTier?: number } | null;
  blockPick: boolean;
  setItems: React.Dispatch<React.SetStateAction<LineItemState[]>>;
  picked: React.RefObject<Map<string, any>>;
  priceMap: Record<string, number>;
  tierFor: (productId: string) => number;
  layerLineFor: (product: any) => Parameters<typeof catalogPricing>[1]["layerLine"];
}) {
  const { customer, blockPick, setItems, picked, priceMap, tierFor, layerLineFor } = o;
  React.useEffect(() => {
    if (!customer || blockPick) return;
    setItems((prev) => {
      let changed = false;
      const next = prev.map((it) => {
        const product = it.productId ? picked.current!.get(it.productId) : undefined;
        if (!product || it.priceEdited || it.unitLabel) return it;
        if (it.startedFrom?.customerId === customer.id) return it; // W-1870: this customer's own start stays
        const fresh = catalogPricing(product, {
          customerTier: customerTierFor(undefined, customer.pricingTier),
          customerPrice: priceMap[product.id],
          lineTier: tierFor(product.id),
          layerLine: layerLineFor(product),
        });
        if (fresh.effectivePrice === it.unitPrice && !it.startedFrom) return it;
        changed = true;
        const special = fresh.effectivePrice !== fresh.listPrice;
        return {
          ...it,
          unitPrice: fresh.effectivePrice,
          regularPrice: special ? fresh.listPrice : undefined,
          isSpecialPrice: special,
          pricing: fresh.pricing,
          listPrice: fresh.listPrice,
          priceType: fresh.priceType,
          tierPrices: fresh.tierPrices,
          overrideReason: undefined,
          startedFrom: undefined, // a start never follows a customer switch, nor re-starts
        };
      });
      return changed ? next : prev;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a customer switch, or its prices arriving (blockPick flips open)
  }, [customer?.id, blockPick]);
}
