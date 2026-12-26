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

/** The unit fields a pick on a NEW line starts from. A scan of a distinct code keeps the level it scanned. */
export function pickedUnitFields(product: any, scanQty?: number): Partial<LineItemState> {
  return {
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
    startOnDefaultUnit: !!product && scanQty === undefined,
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

/** A ladder that has not answered by now counts as one that could not be loaded. */
export const LADDER_WAIT_MS = 10_000;

/**
 * Is the added line's ladder still on its way? Save waits for it. While it is not here the row says which unit the line
 * is billed in; once it cannot be had, the line stays on that unit (a late answer must not switch it).
 */
function useLadderState(item: LineItemState, onPending: PendingFn, onGaveUp: () => void) {
  const flag = useUnitsFlag();
  const units = useProductUnits(item.productId ?? "", flag.enabled && !!item.productId);
  const loading = flag.isLoading || units.isLoading;
  const [late, setLate] = React.useState(false);
  React.useEffect(() => {
    setLate(false);
    if (!loading) return;
    const timer = setTimeout(() => setLate(true), LADDER_WAIT_MS);
    return () => clearTimeout(timer);
  }, [loading, item.productId]);
  const failed = !units.data && (late || flag.isError || units.isError);
  const pending = loading && !late;
  // Runs after the picker's own effect (a child), so the default unit is on the line by the time Save goes.
  React.useEffect(() => {
    onPending(item.key, pending);
    return () => onPending(item.key, false);
  }, [item.key, pending, onPending]);
  React.useEffect(() => {
    if (failed && item.startOnDefaultUnit) onGaveUp();
  }, [failed, item.startOnDefaultUnit, onGaveUp]);
  return { enabled: flag.enabled, pending, failed };
}

type PendingFn = (key: string, pending: boolean) => void;

export function NewLineUnit({
  item,
  tier,
  layer,
  onChoose,
  onPending,
  onGaveUp,
}: {
  item: LineItemState;
  tier: number;
  layer?: readonly CustomerLayerUnit[] | null;
  onChoose: (key: string, option: Parameters<typeof chooseUnit>[2], refresh: boolean) => void;
  onPending: PendingFn;
  onGaveUp: () => void;
}) {
  const { enabled, pending, failed } = useLadderState(item, onPending, onGaveUp);
  const size = Number(item.unitsPerBox ?? 0);
  const billedBy = size > 1 ? `${item.unit || "box"} of ${size}` : item.unit || "unit";
  return (
    <LineUnitControl
      item={item as UnitItem}
      enabled={enabled}
      tier={tier}
      layer={layer}
      onChoose={onChoose}
      legacy={
        pending || failed ? (
          <p role="status" className="mt-1 text-xs text-navy/70">
            Billed by the {billedBy}.{" "}
            {failed ? "Other units couldn\u2019t be loaded." : "Loading other units\u2026"}
          </p>
        ) : null
      }
    />
  );
}
