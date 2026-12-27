import { nextLineKey } from "./bill-scan";
import { tappedPackLeaves, type CaseRow } from "./CasePackHint";

/** One line of the New supplier bill form. */
export interface LineItemRow extends CaseRow {
  touched?: boolean; // typed the cost or Pcs/case: a re-pick keeps both
  key?: string; // screen-only
  scanning?: number; // screen-only: codes its own field is looking up
  boxed?: number; // screen-only: what the scan box counted on it meanwhile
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

export const withQty = (row: LineItemRow, qty: string) => ({ ...row, qty });

export const emptyLineItem = (): LineItemRow => ({
  key: nextLineKey(),
  productId: "",
  description: "",
  unit: "",
  qty: "1",
  unitCost: "",
});

/** Days a bill's terms put between its date and its due date. */
export function getDaysForBillTerms(terms: string): number | null {
  switch (terms) {
    case "Due on Receipt":
      return 0;
    case "Net 15":
      return 15;
    case "Net 30":
      return 30;
    case "Net 45":
      return 45;
    case "Net 60":
      return 60;
    default:
      return null;
  }
}
