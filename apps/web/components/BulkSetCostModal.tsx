"use client";

import * as React from "react";
import { Button, Modal, useToast } from "@routeflow/ui/web";
import { useBulkSetCostBasis } from "@/lib/api/inventory";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import type { BulkSetCostResult } from "@routeflow/types";
import { costFields, costSizes, type CostEntry, type CostUnitProduct } from "@/lib/cost-entry";
import { useUnitsEnabled } from "@/lib/api/product-units";
import { shortNameList } from "@/lib/short-name-list";
import { costNotSaved, useCostNotSaved } from "@/lib/use-cost-not-saved";
import { UnitCostInput } from "./UnitCostInput";

type Costs = Record<string, CostEntry>;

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
  const [costs, setCosts] = React.useState<Costs>({});
  const latest = React.useRef(costs);
  const change = (fn: (now: Costs) => Costs) => setCosts((latest.current = fn(latest.current)));
  const listRef = React.useRef<HTMLDivElement>(null);
  const answered = React.useRef(false);

  const entryOf = (from: Costs, id: string): CostEntry => from[id] ?? { figure: "", per: "pack" };
  const sizesOf = (p: (typeof products)[number]) => costSizes(p, (unitsEnabled && p.units) || []);
  const filled = (from: Costs) => Object.values(from).filter((c) => c.figure.trim() !== "").length;
  const namesOf = (ids: string[]) =>
    shortNameList(products.filter((p) => ids.includes(p.id)).map((p) => fullName(p.id, p.name)));
  const filledCount = filled(costs);
  const askedIds = Object.keys(costs).filter((id) => costs[id].ask);
  const asked = askedIds.length;
  const AGAIN = "Open Set Costs again and choose Box or Piece.";
  const closed = useCostNotSaved(
    asked > 0
      ? { title: "Costs not saved", description: `Not saved: ${namesOf(askedIds)}. ${AGAIN}` }
      : null,
  );

  // The list scrolls: bring the first question into view with its whole row, so the product's name shows. After an answer
  // it also takes the focus: the question, not its button, so a second Enter answers nothing.
  React.useEffect(() => {
    const row = Array.from(listRef.current?.children ?? []).find((r) =>
      r.querySelector("[role=group]"),
    );
    row?.scrollIntoView?.({ block: "nearest" });
    if (answered.current) row?.querySelector<HTMLElement>("[role=group]")?.focus();
    answered.current = false;
  }, [asked]);

  // The promise also answers once the window is closed, and for two answers at once; the callbacks of `mutate` don't.
  const save = (sent: Costs, question?: CostEntry) => {
    const items = products
      .filter((p) => entryOf(sent, p.id).figure.trim() !== "")
      .map((p) => ({ productId: p.id, ...costFields(sent[p.id], sizesOf(p)) }));
    if (items.length === 0) return;
    bulkSet.mutateAsync({ items, notes: "Bulk cost basis entry" }).then(
      ({ updated, rows, sizeChanged }: BulkSetCostResult) => {
        // Saved rows leave, rows that need an answer show their question; one typed again since keeps the new figure.
        change((now) => {
          const next = { ...now };
          for (const { productId: id } of items) {
            if (now[id] !== sent[id]) continue;
            const row = rows.find((r) => r.productId === id);
            if (row)
              next[id] = {
                ...sent[id],
                ask: "asTyped" in row ? row : undefined,
                confirmed: undefined,
              };
            else delete next[id];
          }
          return next;
        });
        const left = filled(latest.current);
        const text = [
          updated > 0 && `${updated} product${updated === 1 ? "" : "s"} updated.`,
          sizeChanged.length > 0 &&
            `Sizes changed while you were typing, so these were saved for the pieces you saw: ${namesOf(sizeChanged)}.`,
          rows.length > 0 &&
            `Not saved${closed.current ? "" : " yet"}: ${namesOf(rows.map((r) => r.productId))}. ${closed.current ? AGAIN : "Choose Box or Piece."}`,
        ];
        const description = text.filter(Boolean).join(" ");
        if (closed.current && rows.length > 0) {
          const title = updated > 0 ? "Some costs are not saved" : "Costs not saved";
          toast(costNotSaved({ title, description }));
        } else if (
          updated > 0 &&
          (closed.current || !question || left === 0 || sizeChanged.length)
        ) {
          // An answer with more to come only takes its row away: no message over the next question.
          toast({ title: "Cost bases set", description, variant: "success" });
        }
        if (!closed.current && left === 0) onClose();
      },
      (err: unknown) => {
        if (closed.current) return; // toasted app-wide
        // An answer that didn't save is asked again.
        if (question)
          change((now) => {
            const id = items[0].productId;
            return now[id] === sent[id] ? { ...now, [id]: question } : now;
          });
        ownedErrorToast(toast, err, () => ({
          title: "Failed to set costs",
          description: "Please try again.",
          variant: "error",
        }));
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
                  onChange={(next) => change((now) => ({ ...now, [p.id]: next }))}
                  onAnswer={(next) => {
                    answered.current = true;
                    change((now) => ({ ...now, [p.id]: next }));
                    save({ [p.id]: next }, entry);
                  }}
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
