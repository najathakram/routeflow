import { formatQtySplit } from "@routeflow/pricing";
import { insightPeriodFrom } from "@routeflow/types/api/analytics-insights";
import type {
  InsightPeriodMonths,
  ProductInsightSaleLine,
  ProductInsightsTotals,
} from "@routeflow/types";
import type { ProductSaleLine, ProductSalesSummary } from "./api/product-sales";

/**
 * Pure helpers for the product detail "Sales" card (PR-B). Extracted so the
 * summary strip and row tap-through rules are tested without mounting the
 * screen — mirrors lib/customer-order-filter.ts.
 */

/** `$1,234.56`-style formatting for the summary strip and row prices. */
function money(n: number): string {
  return `$${n.toFixed(2)}`;
}

/**
 * Compact "buyers · qty · price range" line shown above the Sales card rows.
 * Falls back to a shorter form when there's no price data yet (zero-sales,
 * or every line credited to $0). A single distinct price collapses the
 * min–max range to one number instead of "$5.00–$5.00".
 */
export function productSalesSummaryLine(summary: ProductSalesSummary): string {
  const buyers = `${summary.buyers} buyer${summary.buyers === 1 ? "" : "s"}`;
  const qty = `${summary.totalQty} sold`;
  if (summary.minPrice == null || summary.maxPrice == null || summary.avgPrice == null) {
    return `${buyers} · ${qty}`;
  }
  const range =
    summary.minPrice === summary.maxPrice
      ? money(summary.minPrice)
      : `${money(summary.minPrice)}–${money(summary.maxPrice)}`;
  return `${buyers} · ${qty} · ${range} avg ${money(summary.avgPrice)}`;
}

export type ProductSaleRowTarget =
  { screen: "order"; id: string } | { screen: "invoice"; id: string };

/**
 * Where a Sales-card row navigates on tap. `orderId` is null for invoices cut
 * without a backing order (e.g. a manual/POS invoice) — those fall back to
 * the invoice detail, which always exists for a returned line.
 */
export function productSaleRowTarget(
  line: Pick<ProductSaleLine, "orderId" | "invoiceId">,
): ProductSaleRowTarget {
  return line.orderId
    ? { screen: "order", id: line.orderId }
    : { screen: "invoice", id: line.invoiceId };
}

/**
 * A Sales-card row's quantity text, from the line's stored base-piece split: "1 box + 6 pcs".
 * Web parity (SalesHistoryCard). The product's own `unit` is its SELLING unit, never the
 * loose-piece noun, so it is deliberately not passed (#2253: it rendered "1 box + 6 box").
 */
export function productSaleQtyLabel(
  line: Pick<ProductSaleLine, "qty" | "boxes" | "pieces">,
): string {
  return formatQtySplit({ qty: line.qty, boxes: line.boxes, pieces: line.pieces });
}

/** W-1498: window summary "2 buyers · 10 sold · 3 returned · 7 net" from the server totals. */
export function productSalesWindowSummary(totals: ProductInsightsTotals): string {
  const buyers = `${totals.buyers} buyer${totals.buyers === 1 ? "" : "s"}`;
  const sold = `${totals.invoicedQtyPieces} sold`;
  if (totals.returnedQtyPieces === 0) return `${buyers} · ${sold}`;
  return `${buyers} · ${sold} · ${totals.returnedQtyPieces} returned · ${totals.netQtyPieces} net`;
}

/** W-1498: the window margin line (before returns and credits); null when the server omitted the key (viewer may not see cost). */
export function productSalesMarginText(totals: ProductInsightsTotals): string | null {
  const m = totals.margin;
  if (!m) return null;
  const pct = m.marginFraction == null ? "" : ` (${(m.marginFraction * 100).toFixed(1)}%)`;
  const un =
    m.uncostedLines > 0
      ? ` · ${m.uncostedLines} line${m.uncostedLines === 1 ? "" : "s"} without a cost`
      : "";
  // Gross of returns and credit notes (it sits beside a net figure), so the text says so.
  return `Margin ${money(m.margin)}${pct} before returns and credits${un}`;
}

/** W-1498: "3 returned" on a row; null when nothing came back against the line. */
export function productSaleReturnedText(
  line: Pick<ProductInsightSaleLine, "returnedQty">,
): string | null {
  return line.returnedQty > 0 ? `${line.returnedQty} returned` : null;
}

/** W-1498: per-row margin; null when the key is absent, "Margin —" when the cost is unknown. */
export function productSaleLineMarginText(
  line: Pick<ProductInsightSaleLine, "margin">,
): string | null {
  if (!("margin" in line) || line.margin === undefined) return null;
  return line.margin === null ? "Margin —" : `Margin ${money(line.margin)}`;
}

/** W-1498: a preset chip's window; same `insightPeriodFrom` as web (T13). */
export function periodFromPreset(
  today: string,
  months: InsightPeriodMonths,
): { from: string; to: string } {
  return { from: insightPeriodFrom(today, months), to: today };
}
