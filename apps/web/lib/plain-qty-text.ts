import { invoiceLineQtyText, plural } from "@routeflow/pricing";
import { priceFieldUnitWord } from "@/lib/product-unit-label";
import { unitPriceNote } from "@/lib/line-unit-price-note";

/** The stored facts `invoiceLineQtyText` reads; a line with any of them keeps that text untouched. */
interface QtyTextLine {
  qty: number | string;
  boxes?: number | null;
  pieces?: number | null;
  unitLabel?: string | null;
}

/**
 * W-666: the quantity an order line shows. A boxed line or a named-unit line reads exactly what
 * `invoiceLineQtyText` prints ("2 boxes + 3 pcs", "3 Cases"). A plain line (no boxes, no pieces, no
 * unit label) reads its number followed by its unit: "7 bottles", "1 bottle", "7 each". The word is
 * `priceFieldUnitWord`'s (the same word the line's price is quoted per; a blank unit is "each") and
 * agrees with the quantity through the ONE `plural`; nothing here changes the number or any amount.
 * `unit` is the product's selling unit (null for a line with no product); `unitsPerBox` is the line's own
 * pack (`lineDisplayPack`). A line with a pack is priced per the box, so its quantity counts in the SAME word
 * the price note prints ("/ box" -> "3 boxes"), taken from `unitPriceNote` itself, never the product's piece
 * word. Agreement uses the absolute quantity, so -1 reads "-1 bottle".
 */
export function orderLineQtyText(
  line: QtyTextLine,
  word: { unit: string | null | undefined; unitsPerBox?: number | null },
): string {
  const text = invoiceLineQtyText({
    qty: line.qty,
    boxes: line.boxes,
    pieces: line.pieces,
    unitLabel: line.unitLabel,
  });
  const plain = line.boxes == null && line.pieces == null && !(line.unitLabel ?? "").trim();
  if (!plain) return text;
  const packWord = unitPriceNote({ unitPrice: 0, unitsPerBox: word.unitsPerBox })?.per;
  const unit = packWord ?? priceFieldUnitWord({ unit: word.unit });
  // Only a lowercase one-word unit not ending in "s" is agreed with the quantity; any other spelling
  // ("EA", "CASE", "6 pack", "lbs", "units") prints exactly as stored until a unit dictionary exists.
  const agreeable = /^[a-z]+$/.test(unit) && !unit.endsWith("s");
  return `${text} ${agreeable ? plural(unit, Math.abs(Number(line.qty))) : unit}`;
}
