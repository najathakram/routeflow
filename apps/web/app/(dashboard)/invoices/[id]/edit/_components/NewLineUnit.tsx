import * as React from "react";
import { useProductUnits, useUnitsFlag } from "@/lib/api/product-units";
import { LineUnitControl } from "../../../new/_components/LineUnitControl";
import { chooseUnit, type InvoiceUnitFields } from "../../../new/invoice-line-unit-adapter";
import type { CustomerLayerUnit } from "@routeflow/pricing";
import type { LineItemState } from "./edit-body";

/**
 * W-3149: the New sale picker ("sell by Case, Box or Piece") on a line ADDED to a sent sale. A stored line keeps today's
 * row. No price math here: the price is the picked option's (tier and customer layer), and a typed price wins.
 */

// A new line's price type comes from the picker alone, never the stored-only "PROMO".
type UnitItem = LineItemState & InvoiceUnitFields;

/**
 * The unit fields a pick on a NEW line starts from. A scan of a distinct code keeps the level it scanned, and a count
 * already changed stays in the unit it was typed in: only an untouched line (count 1) starts on the default unit.
 */
export function pickedUnitFields(
  product: any,
  scanQty?: number,
  count = 1,
): Partial<LineItemState> {
  return {
    trackedCategoryId: product?.trackedCategoryId,
    unitLabel: undefined,
    unit: product?.unit ?? undefined,
    listPrice: product ? Number(product.pricePerUnit) : undefined,
    tierPrices: product
      ? {
          pricePerUnit: product.pricePerUnit,
          priceTier2: product.priceTier2,
          priceTier3: product.priceTier3,
          priceTier4: product.priceTier4,
          priceTier5: product.priceTier5,
        }
      : undefined,
    packBase: undefined,
    packDisplay: undefined,
    unitFactor: undefined,
    sellBy: undefined,
    pieceUnit: undefined,
    pieceUnitPrice: undefined,
    priceType: undefined,
    priceEdited: false,
    startOnDefaultUnit: !!product && scanQty === undefined && count === 1,
  };
}

/** The line after a unit choice. Run on this line ALONE: the added line is never folded into another one. */
export function withChosenUnit(
  item: LineItemState,
  option: Parameters<typeof chooseUnit>[2],
  refresh: boolean,
  tier: number,
): LineItemState {
  const [next] = chooseUnit<UnitItem>([item as UnitItem], item.key, option, refresh, () => tier);
  return { ...next!, offeredPrice: next!.unitPrice, startedFrom: undefined };
}

/** While the unit list is not here the row says which unit the line is billed in: Save sends it as shown. */
export function useUnitList(item: LineItemState) {
  const { enabled, isLoading, isError } = useUnitsFlag();
  const units = useProductUnits(item.productId ?? "", enabled && !!item.productId);
  const loading = isLoading || units.isLoading;
  const failed = enabled && !units.data && (isError || units.isError);
  const size = Number(item.unitsPerBox ?? 0);
  const billedBy =
    item.unitLabel ||
    (size > 1 ? `${item.unit || (item.id ? "pack" : "box")} of ${size}` : item.unit || "unit");
  const status =
    loading || failed ? (
      <p role="status" className="mt-1 text-xs text-navy/70">
        Sold by: {billedBy}.{" "}
        {failed ? "Other units couldn\u2019t be loaded." : "Loading other units\u2026"}
      </p>
    ) : null;
  return { enabled, data: units.data, status };
}

export function NewLineUnit({
  item,
  tier,
  layer,
  onChoose,
  onSettled,
}: {
  item: LineItemState;
  tier: number;
  layer?: readonly CustomerLayerUnit[] | null;
  /** The units are here (or there are none): the line no longer waits for its default one. */
  onSettled: () => void;
  onChoose: (key: string, option: Parameters<typeof chooseUnit>[2], refresh: boolean) => void;
}) {
  const { enabled, status } = useUnitList(item);
  const settled = !status && !!item.startOnDefaultUnit;
  // The picker's own effect has run by now, so a default unit is already chosen.
  React.useEffect(() => {
    if (settled) onSettled();
  }, [settled]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <LineUnitControl
      item={item as UnitItem}
      enabled={enabled}
      tier={tier}
      layer={layer}
      onChoose={onChoose}
      legacy={status}
    />
  );
}
