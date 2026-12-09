import { formatQtySplit } from "@routeflow/pricing";
import type { InvoiceEditPreview } from "@routeflow/types";

/** The credit note's `reason` column and DTO hold at most this many characters. */
const REASON_MAX = 500;

type ReductionLine = NonNullable<InvoiceEditPreview["reductionLines"]>[number];

/**
 * One line's quantity, in the unit the server stored it in (`reductionLinesOf`): a line with a stored split reads as that
 * split; a pack line stored without one has `qty` in BOXES; a line with no pack is in pieces. The house qty formatter words it.
 */
function qtyText(l: ReductionLine): string {
  if (l.boxes != null || l.pieces != null)
    return formatQtySplit({ qty: l.qty, boxes: l.boxes, pieces: l.pieces });
  if ((l.unitsPerBox ?? 0) > 1)
    // A box count kept to 3 places: a whole count takes the house split words; a part box keeps its figure (the pack's
    // `unitsPerBox` is never multiplied in, a pack can change after the sale).
    return Number.isInteger(l.qty)
      ? formatQtySplit({ qty: l.qty, boxes: l.qty, pieces: 0 })
      : `${formatQtySplit({ qty: l.qty })} boxes`;
  return `${formatQtySplit({ qty: l.qty })} pcs`;
}

/**
 * W-1722: the reason a "credit memo for the difference" opens with. It prints on the customer's invoice once the memo is
 * applied, so it says only what the memo is for: the invoice and the lines the server listed (`reductionLines`). Words only,
 * nothing is added up here.
 */
export function reductionMemoText(
  invoiceNumber: string,
  lines: InvoiceEditPreview["reductionLines"],
): string {
  const head = `Credit toward invoice ${invoiceNumber}`;
  const parts = (lines ?? []).map((l) => `${l.description} ${qtyText(l)}`);
  for (let n = parts.length; n > 0; n--) {
    const more = parts.length - n;
    const text = `${head}: ${parts.slice(0, n).join(", ")}${more ? `, and ${more} more` : ""}.`;
    if (text.length <= REASON_MAX) return text;
  }
  return `${head}.`;
}
