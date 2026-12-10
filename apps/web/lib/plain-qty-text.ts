import { invoiceLineQtyText, plural } from "@routeflow/pricing";
import { priceFieldUnitWord } from "@/lib/product-unit-label";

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
 * `unit` is the product's selling unit; pass null for a line with no product.
 */
export function orderLineQtyText(line: QtyTextLine, unit: string | null | undefined): string {
  const text = invoiceLineQtyText({
    qty: line.qty,
    boxes: line.boxes,
    pieces: line.pieces,
    unitLabel: line.unitLabel,
  });
  const plain = line.boxes == null && line.pieces == null && !(line.unitLabel ?? "").trim();
  if (!plain) return text;
  return `${text} ${plural(priceFieldUnitWord({ unit }), Number(line.qty))}`;
}
