import type { InvoiceEditPreview } from "@routeflow/types";

/** The credit note's `reason` column and DTO hold at most this many characters. */
const REASON_MAX = 500;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * W-1722: the text a "credit memo for the difference" opens with: what the edit removed, line by line, as the server listed it
 * (`reductionLines`). Words only, nothing is added up here. A line with a stored pack reads in boxes and pieces; a line with
 * none (boxes and pieces null) reads in pieces, never boxes.
 */
export function reductionMemoText(
  invoiceNumber: string,
  lines: InvoiceEditPreview["reductionLines"],
): string {
  const head = `Invoice ${invoiceNumber} edited below what was already paid.`;
  const parts = (lines ?? []).map((l) => {
    const split = [
      l.boxes ? plural(l.boxes, "box", "boxes") : "",
      l.pieces ? plural(l.pieces, "piece") : "",
    ].filter(Boolean);
    const packed = l.boxes != null || l.pieces != null;
    return `${l.description}: ${packed && split.length ? split.join(" ") : plural(l.qty, "piece")}`;
  });
  for (let n = parts.length; n > 0; n--) {
    const more = parts.length - n;
    const text = `${head} Removed: ${parts.slice(0, n).join("; ")}${more ? `; and ${more} more` : ""}.`;
    if (text.length <= REASON_MAX) return text;
  }
  return head;
}
