"use client";

import * as React from "react";
import { Button, Modal, useToast } from "@routeflow/ui/web";
import { useBulkSetCostBasis } from "@/lib/api/inventory";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import type { BulkSetCostResult } from "@routeflow/types";
import { costFields, costSizes, type CostEntry, type CostUnitProduct } from "@/lib/cost-entry";
import { useUnitsEnabled } from "@/lib/api/product-units";
import { UnitCostInput } from "./UnitCostInput";

// ─── Bulk Set Costs Modal (products with no cost basis) ───────────────────────

export function BulkSetCostModal({
  products,
  fullName,
  onClose,
}: {
  products: ({
    id: string;
    name: string;
    units?: { id: string; label: string; factorToBase: number }[];
  } & CostUnitProduct)[];
  fullName: (id: string, stored: string) => string;
  onClose: () => void;
}) {
  const bulkSet = useBulkSetCostBasis();
  const { toast } = useToast();
  const unitsEnabled = useUnitsEnabled();
  const [costs, setCosts] = React.useState<Record<string, CostEntry>>({});
  const listRef = React.useRef<HTMLDivElement>(null);

  const entryOf = (from: typeof costs, id: string): CostEntry =>
    from[id] ?? { figure: "", per: "pack" };
  const sizesOf = (p: (typeof products)[number]) => costSizes(p, (unitsEnabled && p.units) || []);
  const filledCount = Object.values(costs).filter((c) => c.figure.trim() !== "").length;
  const asked = Object.values(costs).filter((c) => c.ask).length;

  // The list scrolls: bring the first question into view with its whole row, so the product's name shows.
  React.useEffect(() => {
    if (asked > 0)
      Array.from(listRef.current?.children ?? [])
        .find((row) => row.querySelector("[role=group]"))
        ?.scrollIntoView?.({ block: "nearest" });
  }, [asked]);

  const save = (from: typeof costs) => {
    const items = products
      .map((p) => ({ p, entry: entryOf(from, p.id) }))
      .filter(({ entry }) => entry.figure.trim() !== "")
      .map(({ p, entry }) => ({ productId: p.id, ...costFields(entry, sizesOf(p)) }));
    if (items.length === 0) return;
    bulkSet.mutate(
      { items, notes: "Bulk cost basis entry" },
      {
        onSuccess: ({ updated, rows, sizeChanged }: BulkSetCostResult) => {
          const changed = products
            .filter((p) => sizeChanged.includes(p.id))
            .map((p) => fullName(p.id, p.name));
          if (updated > 0) {
            toast({
              title: "Cost bases set",
              description: `${updated} product${updated === 1 ? "" : "s"} updated.${
                changed.length > 0
                  ? ` Sizes changed while you were typing, so these were saved for the pieces you saw: ${changed.join(", ")}.`
                  : ""
              }`,
              variant: "success",
            });
          }
          if (rows.length === 0) return onClose();
          // The rest is saved: only the rows that need an answer keep their figures.
          setCosts(
            Object.fromEntries(
              rows.map((row) => [
                row.productId,
                {
                  ...entryOf(from, row.productId),
                  ask: "asTyped" in row ? row : undefined,
                  confirmed: undefined,
                },
              ]),
            ),
          );
        },
        onError: (err: unknown) => {
          ownedErrorToast(toast, err, () => ({
            title: "Failed to set costs",
            description: "Please try again.",
            variant: "error",
          }));
        },
      },
    );
  };

  // The last answer finishes the save the person already asked for.
  const answer = (id: string, entry: CostEntry) => {
    const next = { ...costs, [id]: entry };
    setCosts(next);
    if (!Object.values(next).some((c) => c.ask)) save(next);
  };

  return (
    <Modal
      open
      onClose={onClose}
      title="Set missing cost bases"
      description="These products have no purchase history and no cost. Enter what a box costs you (or one piece, for products sold singly). Leave rows blank to skip them."
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          save(costs);
        }}
        className="space-y-4"
      >
        <div ref={listRef} className="max-h-80 space-y-1.5 overflow-y-auto pr-1">
          {products.map((p) => {
            const entry = entryOf(costs, p.id);
            return (
              <div
                key={p.id}
                className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1"
              >
                <span className="min-w-0 flex-1 basis-40 break-words text-sm text-navy">
                  {fullName(p.id, p.name)}
                </span>
                <UnitCostInput
                  className="w-full sm:w-72"
                  label={(size) => `Cost per ${size} for ${fullName(p.id, p.name)}`}
                  hideLabel
                  placeholder="0.00"
                  sizes={sizesOf(p)}
                  entry={entry}
                  onChange={(next) => setCosts((c) => ({ ...c, [p.id]: next }))}
                  onAnswer={(next) => answer(p.id, next)}
                  busy={bulkSet.isPending}
                />
              </div>
            );
          })}
          {products.length === 0 && (
            <p className="py-6 text-center text-sm text-navy/70">
              Every product already has a cost basis.
            </p>
          )}
        </div>
        {asked > 0 && (
          <p className="text-sm text-navy">
            {asked === 1 ? "1 cost needs" : `${asked} costs need`} an answer above.
          </p>
        )}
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
