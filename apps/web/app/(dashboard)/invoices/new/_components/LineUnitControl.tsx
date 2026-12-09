"use client";

import * as React from "react";
import { OrderLineUnitPicker } from "@/components/OrderLineUnitPicker";
import { useProductUnits } from "@/lib/api/product-units";
import { chooseUnit, pickerLayerFor, pickerLineOf } from "../invoice-line-unit-adapter";
import type { CustomerLayerUnit } from "@routeflow/pricing";

// Moved out of page.tsx (W-1870 PR-10, SA-065); behaviour unchanged.
type LineUnitItem = Parameters<typeof pickerLineOf>[0] &
  Parameters<typeof pickerLayerFor>[0] & {
    key: string;
    productId?: string;
    startOnDefaultUnit?: boolean;
  };

/**
 * The "Sell {product} by" picker for one line: the SHARED OrderLineUnitPicker, in the slot the Case | Unit switch
 * used. It owns the row's hooks so the page's `.map()` never calls one. A line that has no picker (units off, not
 * staff, no ladder) renders `legacy`: today's switch, untouched.
 */
export function LineUnitControl({
  item,
  enabled,
  tier,
  layer,
  onChoose,
  legacy,
}: {
  item: LineUnitItem;
  enabled: boolean;
  tier: number;
  /** S19b: the customer's layer rows for this product (priceLayer.layerOf); undefined = master's ladder. */
  layer?: readonly CustomerLayerUnit[] | null;
  onChoose: (key: string, option: Parameters<typeof chooseUnit>[2], refresh: boolean) => void;
  legacy: React.ReactNode;
}) {
  const units = useProductUnits(item.productId ?? "", enabled && !!item.productId);
  const hasPicker = enabled && !!item.productId && (units.data?.length ?? 0) > 0;
  if (!hasPicker) return <>{legacy}</>;
  return (
    <div className="mt-1 [&_select]:h-8 max-md:[&_select]:h-11">
      <OrderLineUnitPicker
        line={pickerLineOf(item, layer)}
        tier={tier}
        layer={pickerLayerFor(item, layer)}
        startOnDefaultUnit={!!item.startOnDefaultUnit}
        onChange={(option, refresh) => onChoose(item.key, option, refresh)}
      />
    </div>
  );
}
