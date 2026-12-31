"use client";

import * as React from "react";
import { fromCents } from "@routeflow/pricing";
import { formatMoney, formatQty } from "@/lib/format";
import { Cost, CostEye, useCostDisplay } from "@/components/cost/CostDisplay";
import { usePlanFlag } from "@/lib/api/plan-flags";
import { planFlagVisible } from "@/lib/plan-gated-nav";
import { usePoReconciliation } from "@/lib/api/vendor-bills";

/** Signed text, the stock-count style: "+" / "−" prefix, so the sign never rests on colour alone.
 *  No shared web helper exists (other pages inline the same expression), so this is the one local copy here. */
const signed = (n: number, fmt: (v: number) => string) =>
  `${n > 0 ? "+" : n < 0 ? "−" : ""}${fmt(Math.abs(n))}`;

/**
 * W-1477 cost reconciliation: ordered / received / billed per PO line, variance = billed minus received.
 * Read-only. Self-gating: no request until the bills flag has loaded and is on; a live (non-VOID) bill must
 * exist; a 403 (no FINANCE) shows nothing, any other error shows a short "could not load" line.
 *
 * Tolerance: a row whose value variance is within the helper's one-cent tolerance (`valueWithinCent`, owned by
 * `reconcilePoLines` in @routeflow/pricing) shows no value variance, so hidden 1-cent rows may not sum to the
 * Totals variance, which is the raw server total (not coloured when the
 * server says it is only rounding, `roundingOnly`). The web never recomputes either rule.
 */
export function PoReconciliation({
  poId,
  nameById,
  ownEye = false,
}: {
  poId: string;
  nameById: Map<string, { name?: string }>;
  /** The page has no eye when the order's own costs were not sent; these values were, by the bills right. */
  ownEye?: boolean;
}) {
  const flag = usePlanFlag("flag.ap_bills");
  const visible = planFlagVisible(flag);
  const { shown } = useCostDisplay();
  const on = flag.resolved && flag.enabled && visible;
  const { data, isError, error } = usePoReconciliation(poId, { enabled: on });
  if (!on) return null;
  if (isError) {
    // A 403 means no FINANCE access: show nothing. Anything else is a real failure and must be visible.
    if ((error as { response?: { status?: number } } | null)?.response?.status === 403) return null;
    return (
      <p role="alert" className="text-xs text-danger" data-testid="po-reconciliation-error">
        Cost reconciliation could not be loaded.
      </p>
    );
  }
  if (!data || !data.bill) return null;

  const moneyCell = (n: number) => (
    <td className="px-3 py-2 text-right">
      <Cost>{formatMoney(n)}</Cost>
    </td>
  );
  const qtyCell = (q: { qty: number; value: number }) => (
    <>
      <td className="px-3 py-2 text-right">{formatQty(q.qty)}</td>
      {moneyCell(q.value)}
    </>
  );
  const { totals } = data;
  return (
    <section aria-labelledby="po-recon-h" className="space-y-2" data-testid="po-reconciliation">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="po-recon-h" className="text-base font-semibold text-navy">
          Cost reconciliation
        </h3>
        {ownEye && <CostEye />}
      </div>
      <div className="overflow-x-auto rounded-lg border border-surface-border bg-white">
        <table className="w-full text-xs">
          <thead className="bg-surface-raised text-navy/70">
            <tr>
              <th className="px-3 py-2 text-left font-medium">Product</th>
              {["Ordered", "Received", "Billed"].map((h) => (
                <th key={h} colSpan={2} className="px-3 py-2 text-right font-medium">
                  {h} (qty, value)
                </th>
              ))}
              <th colSpan={2} className="px-3 py-2 text-right font-medium">
                Variance (billed minus received)
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-surface-border">
            {data.rows.map((r) => {
              const v = r.variance;
              const dir = !v.valueWithinCent ? v.value : v.qtyMatched ? 0 : v.qty;
              const tone = dir > 0 ? "text-danger" : "text-warning";
              return (
                <tr key={r.productId}>
                  <td className="px-3 py-2 text-left">
                    {nameById.get(r.productId)?.name ?? "Item"}
                  </td>
                  {qtyCell(r.ordered)}
                  {qtyCell(r.received)}
                  {qtyCell(r.billed)}
                  <td className={`px-3 py-2 text-right ${tone}`}>
                    {!v.qtyMatched && signed(v.qty, formatQty)}
                  </td>
                  <td className={`px-3 py-2 text-right font-medium ${tone}`}>
                    {!v.valueWithinCent && <Cost>{signed(v.value, formatMoney)}</Cost>}
                    {dir !== 0 && (
                      <span className="ml-1 font-semibold">
                        {dir > 0 ? "Over-billed" : "Under-billed"}
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
            {data.notOnPo.map((l, i) => (
              <tr key={`${l.productId ?? "none"}-${i}`}>
                <td className="px-3 py-2 text-left">
                  {/* The API returns product ids only, and these products are by definition not on the PO,
                      so no name lookup here can resolve. */}
                  {l.productId ? "Not on PO: product not on this PO" : "Not on PO"}
                </td>
                <td colSpan={4} />
                {qtyCell(l)}
                <td className="px-3 py-2 text-right">{signed(l.qty, formatQty)}</td>
                <td className="px-3 py-2 text-right">
                  <Cost>{signed(l.value, formatMoney)}</Cost>
                </td>
              </tr>
            ))}
            {totals.roundingCents !== 0 && (
              <tr>
                <td className="px-3 py-2 text-left">Rounding</td>
                <td colSpan={7} />
                <td className="px-3 py-2 text-right">
                  <Cost>{signed(fromCents(totals.roundingCents), formatMoney)}</Cost>
                </td>
              </tr>
            )}
            <tr className="bg-surface-raised font-semibold">
              <td className="px-3 py-2 text-left">Totals</td>
              {[totals.ordered, totals.received, totals.billed].map((n, i) => (
                <React.Fragment key={i}>
                  <td />
                  {moneyCell(n)}
                </React.Fragment>
              ))}
              <td />
              <td
                className={`px-3 py-2 text-right ${totals.roundingOnly || !shown ? "" : totals.variance > 0 ? "text-danger" : totals.variance < 0 ? "text-warning" : ""}`}
              >
                <Cost>{signed(totals.variance, formatMoney)}</Cost>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  );
}
