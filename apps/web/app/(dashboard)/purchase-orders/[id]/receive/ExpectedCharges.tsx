"use client";

import * as React from "react";
import type { ChargeRow } from "@routeflow/types";
import { roundMoney } from "@routeflow/pricing";
import { formatMoney } from "@/lib/format";

/**
 * W-1482 E1a: the extra costs expected on this order (freight, duty), read-only. Each is shown as "Expected" and never as
 * paid; they are estimates and do not change what the receipt posts. Adding and voiding come in E1b.
 */
export function ExpectedCharges({ charges }: { charges: ChargeRow[] }) {
  const total = roundMoney(charges.reduce((t, c) => t + c.amount, 0));
  return (
    <section aria-labelledby="expected-costs-h" className="space-y-2">
      <h3 id="expected-costs-h" className="text-sm font-semibold text-navy">
        Expected extra costs
      </h3>
      <p className="text-xs text-navy/70">
        Estimates for this order, like freight or duty. They are not paid and do not change what you
        receive.
      </p>
      {charges.length === 0 ? (
        <p className="text-xs text-navy/70">No extra costs added.</p>
      ) : (
        <ul className="divide-y divide-surface-border rounded border border-surface-border">
          {charges.map((c) => (
            <li
              key={c.id}
              className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm text-navy"
            >
              <span className="min-w-0 flex-1 break-words">{c.label || "Extra cost"}</span>
              <span className="rounded bg-surface-muted px-1.5 py-0.5 text-[11px] font-medium">
                Expected
              </span>
              <span className="font-medium">{formatMoney(c.amount)}</span>
            </li>
          ))}
        </ul>
      )}
      {charges.length > 0 && (
        <p data-testid="expected-total" className="text-right text-xs font-medium text-navy">
          Expected total {formatMoney(total)}
        </p>
      )}
    </section>
  );
}
