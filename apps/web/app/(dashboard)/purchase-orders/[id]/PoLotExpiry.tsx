"use client";

import * as React from "react";
import { Button, useToast } from "@routeflow/ui/web";
import type { PoLotExpiry as PoLotExpiryRow } from "@routeflow/types";
import { useUpdatePurchaseOrder } from "@/lib/api/inventory";
import { formatDayLabel } from "@/lib/day-label";

interface Line {
  productId: string;
  qtyReceived: number | string;
  product?: { name?: string } | null;
}

/**
 * W-2481: the expiry day of what was received, per product, with one "Change" step. It sends `lotExpiry` and nothing
 * else (a header-class edit: no stock movement, no re-apply question). An empty date clears it.
 */
export function PoLotExpiry({
  poId,
  items,
  lotExpiry,
}: {
  poId: string;
  items: Line[];
  lotExpiry: PoLotExpiryRow[];
}) {
  const update = useUpdatePurchaseOrder({ localErrorToast: true });
  const { toast } = useToast();
  const [editing, setEditing] = React.useState<string | null>(null);
  const [draft, setDraft] = React.useState("");
  const dates = new Map(lotExpiry.map((l) => [l.productId, l]));
  const received = [
    ...new Map(
      items.filter((i) => Number(i.qtyReceived) > 0).map((i) => [i.productId, i]),
    ).values(),
  ];
  if (received.length === 0) return null;

  const save = (productId: string) =>
    update.mutate(
      { id: poId, lotExpiry: [{ productId, expiryDate: draft || null }] },
      {
        onSuccess: () => setEditing(null),
        onError: () => toast({ title: "Couldn't change the expiry date", variant: "error" }),
      },
    );

  return (
    <section aria-labelledby="po-expiry-h" className="space-y-2">
      <h3 id="po-expiry-h" className="text-base font-semibold text-navy">
        Expiry dates
      </h3>
      <ul className="divide-y divide-surface-border rounded-lg border border-surface-border bg-white text-sm">
        {received.map((i) => {
          const d = dates.get(i.productId);
          return (
            <li key={i.productId} className="flex flex-wrap items-center gap-x-3 gap-y-1 p-3">
              <span className="min-w-0 flex-1 break-words font-medium text-navy [overflow-wrap:anywhere]">
                {i.product?.name ?? "Product"}
              </span>
              {editing === i.productId ? (
                <>
                  <input
                    type="date"
                    aria-label={`Expiry date ${i.product?.name ?? ""}`}
                    className="min-h-[44px] rounded border border-surface-border px-2 text-sm"
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                  />
                  <Button size="sm" onClick={() => save(i.productId)} disabled={update.isPending}>
                    Save
                  </Button>
                  <Button size="sm" variant="secondary" onClick={() => setEditing(null)}>
                    Cancel
                  </Button>
                </>
              ) : (
                <>
                  <span className="text-navy/70">
                    {d
                      ? `${formatDayLabel(d.expiryDate)}${d.distinctDates > 1 ? ` (earliest of ${d.distinctDates} dates)` : ""}`
                      : "No date recorded"}
                  </span>
                  <button
                    type="button"
                    className="min-h-[44px] text-brand-500 hover:underline"
                    onClick={() => {
                      setDraft(d?.expiryDate ?? "");
                      setEditing(i.productId);
                    }}
                  >
                    Change
                  </button>
                </>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
