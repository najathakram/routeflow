import { isCaseCostSuspect } from "@routeflow/pricing";
import type { LastBilledPrice } from "@routeflow/types";
import { fmtCalendarDate } from "@/lib/formatting";
import type { CasePackHint } from "./CasePackHint";

/** True while a bill line's case cost was left blank by the 2x box-price rule and is still empty (W-2135). */
const hintOn = (row: { suspectCost?: boolean; unitCost: string }) =>
  !!row.suspectCost && row.unitCost === "";

/** Spread on the case-cost input so a screen reader reads the hint, any error and the last price with the field. */
export const caseCostHintProps = (
  row: { suspectCost?: boolean; unitCost: string; productId?: string; id?: string },
  i: number,
  errorId?: string,
) => {
  const last = row.productId && !row.id && `vb-last-price-${i}`;
  const ids = [errorId, hintOn(row) && `vb-cost-hint-${i}`, last].filter(Boolean).join(" ");
  return {
    ...(errorId ? { "aria-invalid": true } : {}),
    ...(ids ? { "aria-describedby": ids } : {}),
  };
};

/** The one-line ask under an empty case-cost field; it wraps inside a narrow column at 390 px. */
export function CaseCostHint({
  row,
  i,
}: {
  row: { suspectCost?: boolean; unitCost: string };
  i: number;
}) {
  if (!hintOn(row)) return null;
  return (
    <p id={`vb-cost-hint-${i}`} className="mt-1 break-words text-xs text-navy/70">
      Type the cost per case from the bill.
    </p>
  );
}

/**
 * W-3053: what this supplier last charged for the line's product in its case size. Words only. The paragraph always
 * stands at one line's height, so an answer that comes late moves nothing under the pointer.
 */
export function LastPrice({
  row,
  i,
  prices,
  products,
}: Pick<Parameters<typeof CasePackHint>[0], "row" | "products"> & {
  i: number;
  prices?: LastBilledPrice[];
}) {
  const product = products.find((p) => p.id === row.productId);
  const pack = Math.max(Math.trunc(Number(row.packSize) || 0), 1);
  // A bill line that didn't say its pack counts as a piece only on a product not sold in cases.
  const unsaid = Number(product?.unitsPerBox ?? 0) > 1 ? null : 1;
  const last = prices
    ?.filter((l) => l.productId === product?.id && (l.packSize ?? unsaid) === pack)
    .sort((a, b) => b.billedOn.localeCompare(a.billedOn))[0];
  const said =
    last &&
    !(row.unitLabel || row.locked) &&
    !isCaseCostSuspect(last.unitCost, Number(product?.pricePerUnit ?? 0)) &&
    `Last price per ${pack > 1 ? "case" : "piece"}: ${last.unitCost.toFixed(4).replace(/00$/, "")} on ${fmtCalendarDate(last.billedOn)}`;
  return (
    <p id={`vb-last-price-${i}`} className="h-4 whitespace-nowrap text-xs text-navy sm:col-span-5">
      {said}
    </p>
  );
}
