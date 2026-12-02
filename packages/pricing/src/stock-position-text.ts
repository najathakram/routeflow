import { unitsLabel } from "./units-label";

/**
 * W-1478: the ONE text of a purchase-order line's stock figures, shared by web (Create / Edit) and mobile
 * (New). The figures come from `GET /inventory/stock-position` (`StockPositionItem` in @routeflow/types, a
 * structural match here so this package needs no dependency). Every count is in pieces and reads through
 * `unitsLabel` with the product's LIVE pack: stock is today's, never a line's stored pack.
 */
export interface StockPositionFigures {
  availablePieces: number | null;
  reservedPieces: number | null;
  onHandPieces: number | null;
  incomingPieces: number;
  incomingPoCount: number;
  draftPieces: number;
}

export type StockPositionKey =
  "onHand" | "reserved" | "available" | "incoming" | "drafts" | "recipe";

export interface StockPositionPart {
  key: StockPositionKey;
  text: string;
  /** True only on an available figure at or below zero: nothing left to sell. */
  warn: boolean;
}

/**
 * The parts in reading order: On hand, Reserved, Available, then Incoming and In drafts when above zero.
 * A RECIPE product (null figures) has no honest stock number: "Stock follows its components".
 */
export function stockPositionLines(
  item: StockPositionFigures,
  livePack: number | null | undefined,
  /** `reservedComplete: false` (the API read a full window of open orders): reserved and on hand are floors. */
  opts: { reservedComplete?: boolean } = {},
): StockPositionPart[] {
  const floor = opts.reservedComplete === false ? "at least " : "";
  const pack = Number(livePack ?? 0) > 1 ? Number(livePack) : null;
  const label = (n: number) => unitsLabel(n, pack);
  const parts: StockPositionPart[] = [];
  if (item.availablePieces == null || item.onHandPieces == null || item.reservedPieces == null) {
    parts.push({ key: "recipe", text: "Stock follows its components", warn: false });
  } else {
    parts.push({ key: "onHand", text: `On hand ${floor}${label(item.onHandPieces)}`, warn: false });
    parts.push({
      key: "reserved",
      text: `Reserved ${floor}${label(item.reservedPieces)}`,
      warn: false,
    });
    parts.push({
      key: "available",
      text: `Available ${label(item.availablePieces)}`,
      warn: item.availablePieces <= 0,
    });
  }
  if (item.incomingPieces > 0) {
    const pos = item.incomingPoCount === 1 ? "1 PO" : `${item.incomingPoCount} POs`;
    parts.push({
      key: "incoming",
      text: `Incoming ${label(item.incomingPieces)} on ${pos}`,
      warn: false,
    });
  }
  if (item.draftPieces > 0) {
    parts.push({ key: "drafts", text: `In drafts ${label(item.draftPieces)}`, warn: false });
  }
  return parts;
}
