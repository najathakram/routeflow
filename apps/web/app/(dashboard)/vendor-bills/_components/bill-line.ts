import { nextLineKey } from "./bill-scan";
import { tappedPackLeaves, type CaseRow } from "./CasePackHint";

/** One line of the New supplier bill form. */
export interface LineItemRow extends CaseRow {
  touched?: boolean; // typed the cost or Pcs/case: a re-pick keeps both
  packTyped?: boolean; // Pcs/case typed: kept with the bill (W-2995)
  key?: string; // screen-only
  scanning?: number; // screen-only: codes its own field is looking up
  description: string;
  unit: string;
  /** From a purchase order: the line states its own unit (SA-1207 P2b). Cleared when the product changes. */
  packSize?: number;
  unitLabel?: string;
}

/** A line with an edit or a re-pick applied. */
export function patchLine(row: LineItemRow, updates: Partial<LineItemRow>): LineItemRow {
  // A different product is a different unit: the PO line pack and label go with the old one.
  const swapped = updates.productId !== undefined && updates.productId !== row.productId;
  return {
    ...row,
    ...(swapped && row.unitLabel ? { packSize: undefined, unitLabel: undefined } : {}),
    ...tappedPackLeaves(row, updates, undefined),
    ...updates,
  };
}

export const emptyLineItem = (): LineItemRow => ({
  key: nextLineKey(),
  productId: "",
  description: "",
  unit: "",
  qty: "1",
  unitCost: "",
});
