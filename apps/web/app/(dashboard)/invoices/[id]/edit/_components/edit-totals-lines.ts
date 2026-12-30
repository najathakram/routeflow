import { normalizeBoxesPieces } from "@routeflow/pricing";
import type { EditedLine, StoredLine } from "@/components/ProductTotals";
import { isCharge } from "../../../new/_components/use-sale-submit";

/** The Edit invoice form's row, as far as the count reads it. */
interface FormLine {
  id?: string;
  productId?: string | null;
  description: string;
  unitPrice: number;
  systemKind?: string | null;
  charge?: boolean;
  qty: number;
  unitsPerBox?: number;
  unitLabel?: string;
  /** Set by a pick in the unit list: `unitFactor` is that unit's pieces. */
  sellBy?: string;
  unitFactor?: number;
  locked?: boolean;
  storedBoxes?: number;
  storedPieces?: number;
}

/**
 * W-2719: the Edit invoice form as counted lines. The seeded blank row and a new charge are not goods.
 * A line nobody touched is its stored row: the form drops loose pieces, packs and missing counts.
 */
export function editTotalsLines(items: FormLine[], stored: ReadonlyArray<StoredLine>) {
  return items
    .filter(
      (it) =>
        !isCharge({ charge: it.charge, productId: it.productId ?? undefined }) &&
        (it.productId || it.description.trim() || Number(it.unitPrice) > 0),
    )
    .map((it) => {
      // W-3746: a unit picked in this edit counts from the form alone; the stored unit no longer holds
      const picked = it.sellBy != null || it.unitFactor != null;
      const row = picked
        ? undefined
        : stored.find((s) => s.id === it.id && s.productId === it.productId);
      // same line, product and quantity (a unit line's form qty is its count of units)
      if (row && it.qty === Number(it.unitLabel ? (row.boxes ?? row.qty) : row.qty))
        return row as EditedLine;
      const figures = {
        id: it.id,
        productId: it.productId,
        systemKind: it.systemKind,
        qty: it.qty,
      };
      // a sent sale's unit line holds the count of its unit, not pieces
      if (it.unitLabel) {
        const factor = Number(it.unitFactor ?? row?.unitsPerBox ?? 1) || 1;
        const qty = it.qty * factor;
        return { ...figures, unitLabel: it.unitLabel, boxes: it.qty, qty, unitsPerBox: factor };
      }
      const split = it.locked
        ? { boxes: it.storedBoxes, pieces: it.storedPieces }
        : Number(it.unitsPerBox) > 1
          ? normalizeBoxesPieces({ qty: it.qty, unitsPerBox: it.unitsPerBox })
          : { boxes: null, pieces: null };
      return {
        ...figures,
        unitLabel: row?.unitLabel,
        // a changed line that lost its split still knows the pack it was sold in
        unitsPerBox: it.unitsPerBox ?? (row?.unitsPerBox as number | null | undefined),
        boxes: split.boxes,
        pieces: split.pieces,
      };
    });
}
