import { invoiceLineQtyText } from "@/lib/invoice-line-unit";
import { roundMoney } from "@routeflow/pricing";
import type { InvoiceEditPreview, SaleEditAnswerPreview } from "@routeflow/types";

/** Credit made, used or given back, or a memo spent. One list: no quiet save, and W-2604's Undo withheld. */
export const movedCredit = (a: SaleEditAnswerPreview): boolean =>
  !!(a.creditCreated || a.creditReturned || a.creditUsed || a.memoUsed || a.creditMoved);

/**
 * W-2602: may this save go without the "What changes" step? Only the server's own answer says so, and anything missing
 * or unknown is a no. Values are compared, never worked out here.
 */
export function nothingSurprising(
  preview: InvoiceEditPreview | null | undefined,
  shownTotal: number,
  /** The footer and the save both drop the stored tax now, so the totals agree: ask anyway. */
  exemptButTaxed: boolean,
): boolean {
  const sale = preview?.saleEdit;
  const kept = sale?.byAnswer?.KEPT;
  return (
    !exemptButTaxed &&
    !!sale &&
    !!kept &&
    preview.route === "in_place" &&
    preview.wouldRefuse === null &&
    kept.wouldRefuse === null &&
    kept.retryable === false &&
    // The footer bills at the stored rate; the save re-taxes at today's. Never store a total the page didn't show.
    typeof kept.totalAfter === "number" &&
    roundMoney(kept.totalAfter) === roundMoney(shownTotal) &&
    sale.shippedCuts?.length === 0 &&
    !movedCredit(kept) &&
    !!preview.statusBefore &&
    kept.statusAfter === preview.statusBefore &&
    preview.creditedBefore === 0 &&
    !kept.orderBackToPending
  );
}

/** A line as stored on the invoice, or as added in the form: what says how it is sold. */
export interface SoldLine {
  orderItemId?: string | null;
  productId?: string | null;
  unitsPerBox?: number | null;
  /** Stored lines only; null = billed by the piece even when a pack is on record. */
  boxes?: number | null;
  unitLabel?: string | null;
}
export interface Sold {
  pack: number;
  label: string;
}

/** How the matching lines are sold; null for plain pieces, and when the lines don't agree. */
export function soldAs(lines: readonly SoldLine[], match: (l: SoldLine) => boolean): Sold | null {
  const found = new Map<string, Sold>();
  for (const l of lines.filter(match)) {
    const pack = l.boxes !== null && Number(l.unitsPerBox) > 1 ? Number(l.unitsPerBox) : 1;
    const label = (l.unitLabel ?? "").trim();
    found.set(`${pack}|${label}`, { pack, label });
  }
  const [only, ...rest] = found.values();
  return only && rest.length === 0 && (only.pack > 1 || only.label) ? only : null;
}

/** A count of pieces in the line's own words: "2 boxes + 3 pcs", "2 Cases". */
export function soldQty(pieces: number, { pack, label }: Sold): string {
  return invoiceLineQtyText(
    pack > 1
      ? {
          qty: pieces,
          boxes: Math.floor(pieces / pack),
          pieces: pieces % pack,
          unitLabel: label,
        }
      : { qty: pieces, unitLabel: label },
  );
}

type StockRows = ReadonlyArray<{ productId: string; pieces: number }>;

/** "2 boxes and 3 pieces": the rows' counts, whichever way they move. */
export function stockCount(rows: StockRows, lines: readonly SoldLine[]): string {
  let loose = 0;
  const parts: string[] = [];
  for (const r of rows) {
    const sold = soldAs(lines, (l) => l.productId === r.productId);
    if (sold) parts.push(soldQty(Math.abs(r.pieces), sold));
    else loose += Math.abs(r.pieces);
  }
  if (loose) parts.push(loose === 1 ? "1 piece" : `${loose} pieces`);
  return parts.join(" and ");
}

/** What a saved change did to stock, from the server's rows (- out, + back); "" when nothing moved. */
export function stockWords(rows: StockRows, lines: readonly SoldLine[]): string {
  const out = rows.filter((r) => r.pieces < 0);
  const back = rows.filter((r) => r.pieces > 0);
  return [
    out.length && `${stockCount(out, lines)} left stock.`,
    back.length && `${stockCount(back, lines)} went back to stock.`,
  ]
    .filter(Boolean)
    .join(" ");
}
