"use client";

import * as React from "react";
import { Button, Modal, useToast } from "@routeflow/ui/web";
import { useBulkSetCostBasis } from "@/lib/api/inventory";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { pieceCostFromSellingUnit } from "@routeflow/pricing";

// ─── Bulk Set Costs Modal (products with no cost basis) ───────────────────────

export function BulkSetCostModal({
  products,
  fullName,
  onClose,
}: {
  products: { id: string; name: string; unitsPerBox?: number | null }[];
  fullName: (id: string, stored: string) => string;
  onClose: () => void;
}) {
  const bulkSet = useBulkSetCostBasis();
  const { toast } = useToast();
  const [costs, setCosts] = React.useState<Record<string, string>>({});

  const filledCount = Object.values(costs).filter((v) => v.trim() !== "").length;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const items = products
      .filter((p) => (costs[p.id] ?? "").trim() !== "")
      .map((p) => ({
        productId: p.id,
        unitCost: pieceCostFromSellingUnit(costs[p.id], p.unitsPerBox),
      }));
    if (items.length === 0) return;
    bulkSet.mutate(
      { items, notes: "Bulk cost basis entry" },
      {
        onSuccess: (result: { updated: number }) => {
          toast({
            title: "Cost bases set",
            description: `${result.updated} product${result.updated === 1 ? "" : "s"} updated.`,
            variant: "success",
          });
          onClose();
        },
        onError: (err: unknown) =>
          ownedErrorToast(toast, err, () => ({
            title: "Failed to set costs",
            description: "Please try again.",
            variant: "error",
          })),
      },
    );
  };

  return (
    <Modal
      open
      onClose={onClose}
      title="Set missing cost bases"
      description="These products have no purchase history and no cost. Enter what a box costs you (or one piece, for products sold singly). Leave rows blank to skip them."
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="max-h-80 space-y-1.5 overflow-y-auto pr-1">
          {products.map((p) => {
            const boxed = Number(p.unitsPerBox ?? 0) > 1;
            const typed = (costs[p.id] ?? "").trim() !== "";
            return (
              <div
                key={p.id}
                className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1"
              >
                <span className="min-w-0 flex-1 basis-40 break-words text-sm text-navy">
                  {fullName(p.id, p.name)}
                </span>
                <div className="shrink-0">
                  <div className="flex items-center gap-1.5">
                    <div className="relative w-28">
                      <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-xs text-navy/50">
                        $
                      </span>
                      <input
                        type="number"
                        min={0}
                        step={0.0001}
                        value={costs[p.id] ?? ""}
                        onChange={(e) => setCosts((c) => ({ ...c, [p.id]: e.target.value }))}
                        className="w-full rounded border border-surface-border py-1.5 pl-6 pr-2 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
                        placeholder="0.00"
                        aria-label={`${boxed ? "Cost per box" : "Cost per piece"} for ${fullName(p.id, p.name)}`}
                      />
                    </div>
                    {boxed && <span className="text-xs text-navy/70">per box</span>}
                  </div>
                  {boxed && (
                    <p className="mt-0.5 text-[11px] text-navy/60" aria-live="polite">
                      {typed &&
                        `$${pieceCostFromSellingUnit(costs[p.id], p.unitsPerBox).toFixed(4)} per piece`}
                    </p>
                  )}
                </div>
              </div>
            );
          })}
          {products.length === 0 && (
            <p className="py-6 text-center text-sm text-navy/70">
              Every product already has a cost basis.
            </p>
          )}
        </div>
        <div className="flex justify-end gap-2 border-t border-surface-border pt-3">
          <Button variant="secondary" type="button" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={bulkSet.isPending} disabled={filledCount === 0}>
            Set {filledCount > 0 ? `${filledCount} ` : ""}Cost{filledCount === 1 ? "" : "s"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
