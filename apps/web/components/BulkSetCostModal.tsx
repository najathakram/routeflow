"use client";

import * as React from "react";
import { Button, Modal, useToast } from "@routeflow/ui/web";
import { useBulkSetCostBasis } from "@/lib/api/inventory";
import { pieceCostFromEntered } from "@/components/SetCostModal";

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
        unitCost: pieceCostFromEntered(costs[p.id], p.unitsPerBox),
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
        onError: () =>
          toast({
            title: "Failed to set costs",
            description: "Please try again.",
            variant: "error",
          }),
      },
    );
  };

  return (
    <Modal
      open
      onClose={onClose}
      title="Set missing cost bases"
      description="These products have no purchase history and no cost — enter what a unit costs you. Leave rows blank to skip them."
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="max-h-80 space-y-1.5 overflow-y-auto pr-1">
          {products.map((p) => (
            <div key={p.id} className="flex items-center justify-between gap-3 pb-3">
              <span
                className="min-w-0 flex-1 truncate text-sm text-navy"
                title={fullName(p.id, p.name)}
              >
                {fullName(p.id, p.name)}
              </span>
              <div className="relative w-32 shrink-0">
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
                  placeholder={Number(p.unitsPerBox ?? 0) > 1 ? "per box" : "0.00"}
                  aria-label={`${Number(p.unitsPerBox ?? 0) > 1 ? "Cost per box" : "Unit cost"} for ${fullName(p.id, p.name)}`}
                />
                {Number(p.unitsPerBox ?? 0) > 1 && (costs[p.id] ?? "").trim() !== "" && (
                  <span
                    className="absolute -bottom-3.5 right-0 text-[10px] text-navy/60"
                    aria-live="polite"
                  >
                    ${pieceCostFromEntered(costs[p.id], p.unitsPerBox).toFixed(4)} per piece
                  </span>
                )}
              </div>
            </div>
          ))}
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
