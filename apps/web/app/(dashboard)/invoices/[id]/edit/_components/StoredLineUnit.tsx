import * as React from "react";
import { Select } from "@routeflow/ui/web";
import { unitNameKey, type CustomerLayerUnit } from "@routeflow/pricing";
import { useProductUnits, useUnitsFlag } from "@/lib/api/product-units";
import { useProductsByIds } from "@/lib/api/products";
import { buildUnitOptions, unitOptionText, withLayerPrices } from "@/lib/unit-options";
import { pickedUnitFields, withChosenUnit } from "./NewLineUnit";
import type { LineItemState } from "./edit-body";

/**
 * W-3151: what a line already on a sent sale is sold by. Nothing here runs on its own: no default, no re-price, so a
 * list that arrives late or fails leaves the line as stored. A pick takes that unit's price and starts its count again;
 * the unit the line was sold by is the stored line, exactly as it was.
 */
export function StoredLineUnit({
  item,
  stored,
  tier,
  layer,
  packPriceFor,
  onReplace,
}: {
  item: LineItemState;
  /** The line as the invoice holds it. */
  stored: LineItemState;
  tier: number;
  layer?: readonly CustomerLayerUnit[] | null;
  packPriceFor: (product: any) => number;
  onReplace: (next: LineItemState) => void;
}) {
  const { enabled } = useUnitsFlag();
  const ladder = useProductUnits(item.productId ?? "", enabled && !!item.productId);
  const units = enabled ? (ladder.data ?? []) : [];
  const [product] = useProductsByIds(units.length ? [item.productId!] : []).data;
  if (!product || !units.length) return null;

  const packPrice = packPriceFor(product);
  let all;
  try {
    all = withLayerPrices(buildUnitOptions(product, units, tier, packPrice), product, tier, layer);
  } catch {
    return null; // as UnitPicker: a bad tier never takes the page down
  }
  const was = stored.unitLabel ?? "";
  // A plain line's pieces are already typed beside its boxes, at its own sold pack: no Piece choice for it.
  const options = all.filter((o) => was || o.kind !== "piece");
  const current =
    item.unitLabel ??
    (item.sellBy === "unit" ? (options.find((o) => o.kind === "piece")?.value ?? "") : "");
  const match = (value: string) => options.find((o) => unitNameKey(o.value) === unitNameKey(value));
  if (!options.some((o) => o.kind === "level") || !match(current)) return null;

  const pick = (value: string) => {
    if (unitNameKey(value) === unitNameKey(was)) return onReplace(stored);
    const option = match(value)!;
    const upb = Number(product.unitsPerBox ?? 0);
    const { key, id, orderItemId, productId, description, taxRate, discount, notes } = stored;
    const next = withChosenUnit(
      {
        ...{ key, id, orderItemId, productId, description, taxRate, discount, notes },
        ...pickedUnitFields(product),
        startOnDefaultUnit: false,
        unitsPerBox: upb > 1 ? upb : undefined,
        qty: upb > 1 ? upb : 1,
        unitPrice: packPrice,
      },
      option,
      false,
      tier,
    );
    onReplace(option.kind === "piece" ? { ...next, qty: 1 } : next);
  };

  return (
    <div className="mt-1">
      <Select
        aria-label={`Sell ${item.description} by`}
        className="h-8 max-md:h-11"
        value={match(current)!.value}
        onChange={(e) => pick(e.target.value)}
        options={options.map((o) => ({
          value: o.value,
          label:
            unitNameKey(o.value) === unitNameKey(was)
              ? `${o.label} (as ordered)`
              : unitOptionText(o),
        }))}
      />
    </div>
  );
}
