"use client";

import * as React from "react";
import { fromCents } from "@routeflow/pricing";
import { formatMoney } from "@/lib/format";
import { usePlanFlag } from "@/lib/api/plan-flags";
import { planFlagVisible } from "@/lib/plan-gated-nav";
import { usePoReconciliation } from "@/lib/api/vendor-bills";

const num = (n: number) => String(Number(n.toFixed(2)));
/** Signed text, the stock-count style: "+" / "−" prefix, so the sign never rests on colour alone. */
const signed = (n: number, fmt: (v: number) => string) =>
  `${n > 0 ? "+" : n < 0 ? "−" : ""}${fmt(Math.abs(n))}`;

/**
 * W-1477 cost reconciliation: ordered / received / billed per PO line, variance = billed minus received.
 * Read-only. Self-gating: hidden until the bills flag allows it and a live (non-VOID) bill exists; a 403
 * (no FINANCE) shows nothing, with no toast and no server text.
 */
export function PoReconciliation({
  poId,
  nameById,
}: {
  poId: string;
  nameById: Map<string, { name?: string }>;
}) {
  const flag = usePlanFlag("flag.ap_bills");
  const visible = planFlagVisible(flag);
  const { data, isError } = usePoReconciliation(poId, { enabled: visible });
  if (!visible || isError || !data || !data.bill) return null;

  const qtyCell = (q: { qty: number; value: number }) => (
    <>
      <td className="px-3 py-2 text-right">{num(q.qty)}</td>
      <td className="px-3 py-2 text-right">{formatMoney(q.value)}</td>
    </>
  );
  const { totals } = data;
  return (
    <section aria-labelledby="po-recon-h" className="space-y-2" data-testid="po-reconciliation">
      <h3 id="po-recon-h" className="text-base font-semibold text-navy">
        Cost reconciliation
      </h3>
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
                    {!v.qtyMatched && signed(v.qty, num)}
                  </td>
                  <td className={`px-3 py-2 text-right font-medium ${tone}`}>
                    {!v.valueWithinCent && signed(v.value, formatMoney)}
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
                  Not on PO
                  {l.productId && nameById.get(l.productId)?.name
                    ? `: ${nameById.get(l.productId)?.name}`
                    : ""}
                </td>
                <td colSpan={4} />
                {qtyCell(l)}
                <td className="px-3 py-2 text-right">{signed(l.qty, num)}</td>
                <td className="px-3 py-2 text-right">{signed(l.value, formatMoney)}</td>
              </tr>
            ))}
            {totals.roundingCents !== 0 && (
              <tr>
                <td className="px-3 py-2 text-left">Rounding</td>
                <td colSpan={7} />
                <td className="px-3 py-2 text-right">
                  {signed(fromCents(totals.roundingCents), formatMoney)}
                </td>
              </tr>
            )}
            <tr className="bg-surface-raised font-semibold">
              <td className="px-3 py-2 text-left">Totals</td>
              <td />
              <td className="px-3 py-2 text-right">{formatMoney(totals.ordered)}</td>
              <td />
              <td className="px-3 py-2 text-right">{formatMoney(totals.received)}</td>
              <td />
              <td className="px-3 py-2 text-right">{formatMoney(totals.billed)}</td>
              <td />
              <td
                className={`px-3 py-2 text-right ${totals.variance > 0 ? "text-danger" : totals.variance < 0 ? "text-warning" : ""}`}
              >
                {signed(totals.variance, formatMoney)}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  );
}
