import * as React from "react";
import { Select } from "@routeflow/ui/web";
import { unitNameKey, withHeldOption, type CustomerLayerUnit } from "@routeflow/pricing";
import { useProductsByIds } from "@/lib/api/products";
import {
  buildUnitOptions,
  heldSnapshotUnitOption,
  unitOptionText,
  withLayerPrices,
} from "@/lib/unit-options";
import { pickedUnitFields, useUnitList, withChosenUnit } from "./NewLineUnit";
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
  hold,
}: {
  item: LineItemState;
  /** The line as the invoice holds it. */
  stored: LineItemState;
  tier: number;
  layer?: readonly CustomerLayerUnit[] | null;
  packPriceFor: (product: any) => number;
  onReplace: (next: LineItemState) => void;
  /** Set while the customer's prices are not here: a pick now would take the list price. */
  hold?: string;
}) {
  const { enabled, data, status } = useUnitList(item);
  const was = stored.unitLabel ?? "";
  const units = enabled ? (data ?? []) : [];
  // A sold unit the product no longer has still needs the product, to be offered back.
  const wanted = units.length || (was && enabled && data);
  const [product] = useProductsByIds(wanted ? [item.productId!] : []).data;
  if (status) return status;
  if (!product) return null;

  const packPrice = packPriceFor(product);
  let all;
  try {
    const row = stored.storedLine as { originalPrice?: number | null } | undefined;
    const listPrice = Number(row?.originalPrice ?? stored.unitPrice);
    const { unitsPerBox } = stored.storedLine ?? {};
    const sold = { unitLabel: was, unitPrice: stored.unitPrice, listPrice };
    all = withHeldOption(
      withLayerPrices(buildUnitOptions(product, units, tier, packPrice), product, tier, layer),
      heldSnapshotUnitOption(
        { ...sold, unitsPerBox: unitsPerBox == null ? null : Number(unitsPerBox) },
        was,
        product,
        units,
      ),
    );
  } catch {
    return null; // as UnitPicker: a bad tier never takes the page down
  }
  // A plain line's pieces are already typed beside its boxes, at its own sold pack: no Piece choice for it.
  const options = all.filter((o) => was || o.kind !== "piece");
  const current =
    item.unitLabel ??
    (item.sellBy === "unit" ? (options.find((o) => o.kind === "piece")?.value ?? "") : "");
  const match = (value: string) => options.find((o) => unitNameKey(o.value) === unitNameKey(value));
  if (!options.some((o) => o.kind === "level") || !match(current)) return null;
  if (hold)
    return (
      <p role="status" className="mt-1 text-xs text-navy/70">
        {hold}
      </p>
    );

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
    // The plain pack is a new line on the order: the discount goes with the old one.
    if (!next.unitLabel) next.discount = 0;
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
          label: o.held
            ? o.label
            : unitNameKey(o.value) === unitNameKey(was)
              ? `${o.label} (as ordered)`
              : unitOptionText(o),
        }))}
      />
    </div>
  );
}
