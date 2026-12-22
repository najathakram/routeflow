import { normalizeBoxesPieces } from "@routeflow/pricing";
import type { StoredLine } from "@/components/ProductTotals";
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
  locked?: boolean;
  storedBoxes?: number;
  storedPieces?: number;
}

/** W-2719: the Edit invoice form as counted lines. The seeded blank row and a new charge are not goods. */
export function editTotalsLines(items: FormLine[], stored: ReadonlyArray<StoredLine>) {
  return items
    .filter(
      (it) =>
        !isCharge({ charge: it.charge, productId: it.productId ?? undefined }) &&
        (it.productId || it.description.trim() || Number(it.unitPrice) > 0),
    )
    .map((it) => {
      const row = stored.find((s) => s.id === it.id && s.productId === it.productId);
      const figures = {
        id: it.id,
        productId: it.productId,
        systemKind: it.systemKind,
        qty: it.qty,
      };
      // a sent sale's unit line holds the count of its unit, not pieces
      if (it.unitLabel) {
        const factor = Number(row?.unitsPerBox ?? 1) || 1;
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
        unitsPerBox: it.unitsPerBox,
        boxes: split.boxes,
        pieces: split.pieces,
      };
    });
}
