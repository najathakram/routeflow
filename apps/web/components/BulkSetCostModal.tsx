"use client";

import * as React from "react";
import { Button, Modal, useToast } from "@routeflow/ui/web";
import { useBulkSetCostBasis } from "@/lib/api/inventory";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import type { BulkSetCostResult } from "@routeflow/types";
import type { CostEntry, CostUnitProduct } from "@/lib/cost-entry";
import { costFields, costSizes, isStored, pieceCostOf } from "@/lib/cost-entry";
import { useUnitsEnabled } from "@/lib/api/product-units";
import { outcomeUnknown } from "@/lib/credit-note-error-copy";
import { shortNameList } from "@/lib/short-name-list";
import { costWarning, dropEarlyClick, useCostSave } from "@/lib/use-cost-save";
import { UnitCostInput } from "./UnitCostInput";

type Costs = Record<string, CostEntry>;

// ─── Bulk Set Costs Modal (products with no cost basis) ───────────────────────

export function BulkSetCostModal({
  products: given,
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
  // The list stays as it was when the window opened: a row that leaves would move the next one under a tap.
  const [products] = React.useState(given);
  const [costs, setCosts] = React.useState<Costs>({});
  const listRef = React.useRef<HTMLDivElement>(null);
  const showQuestion = React.useRef<string>(undefined);

  const entryOf = (id: string): CostEntry => costs[id] ?? { figure: "", per: "pack" };
  const sizesOf = (p: (typeof products)[number]) => costSizes(p, (unitsEnabled && p.units) || []);
  const toSend = (from: Costs) =>
    products.filter((p) => from[p.id]?.figure.trim() && !isStored(from[p.id], sizesOf(p)));
  const openIn = (from: Costs) => toSend(from).filter((p) => from[p.id].ask && !from[p.id].answer);
  const namesOf = (of: typeof products) => shortNameList(of.map((p) => fullName(p.id, p.name)));
  const filledCount = toSend(costs).length;
  const asked = openIn(costs).length;
  const left = toSend(costs).filter((p) => costs[p.id].ask);
  const notSaved = (of: typeof products) =>
    `Not saved: ${namesOf(of)}. Open Set Costs again and choose Box or Piece.`;
  const state = useCostSave(
    left.length > 0 ? { title: "Costs not saved", description: notSaved(left) } : null,
  );

  // The list scrolls: after a save, bring the first question into view with its whole row, so the product's name shows.
  React.useLayoutEffect(() => {
    const first = products.findIndex((p) => p.id === showQuestion.current);
    if (first < 0) return;
    showQuestion.current = undefined;
    state.askedAt = performance.now();
    listRef.current?.children[first]?.scrollIntoView?.({ block: "nearest" });
  }, [costs, products, state]);

  const save = (from: Costs) => {
    const sent = toSend(from);
    if (sent.length === 0 || state.sending) return;
    state.sending = true;
    const items = sent.map((p) => ({
      productId: p.id,
      ...costFields(from[p.id].answer ?? from[p.id], sizesOf(p)),
    }));
    // The promise also answers once the window is closed; the callbacks of `mutate` don't.
    bulkSet.mutateAsync({ items, notes: "Bulk cost basis entry" }).then(
      ({ updated, rows, sizeChanged }: BulkSetCostResult) => {
        const out = products.filter((p) => rows.some((r) => r.productId === p.id));
        const description = [
          updated > 0 && `${updated} product${updated === 1 ? "" : "s"} updated.`,
          sizeChanged.length > 0 &&
            `Sizes changed while you were typing, so these were saved for the pieces you saw: ${namesOf(products.filter((p) => sizeChanged.includes(p.id)))}.`,
          out.length > 0 &&
            (state.closed ? notSaved(out) : `Not saved yet: ${namesOf(out)}. Choose Box or Piece.`),
        ]
          .filter(Boolean)
          .join(" ");
        if (state.closed && out.length > 0) {
          const title = updated > 0 ? "Some costs are not saved" : "Costs not saved";
          toast(costWarning({ title, description }));
        } else if (updated > 0) {
          toast({ title: "Cost bases set", description, variant: "success" });
        }
        if (state.closed) return;
        if (rows.length === 0) return onClose(); // still `sending`: nothing is left to say
        state.sending = false;
        state.unsure = false;
        const next = { ...from };
        for (const p of sent) {
          const row = rows.find((r) => r.productId === p.id);
          next[p.id] = row
            ? { ...from[p.id], ask: "asTyped" in row ? row : undefined, answer: undefined }
            : { ...from[p.id], saved: pieceCostOf(from[p.id].answer ?? from[p.id], sizesOf(p)) };
        }
        showQuestion.current = openIn(next)[0]?.id;
        setCosts(next);
      },
      (err: unknown) => {
        state.sending = false;
        if (outcomeUnknown(err)) {
          state.unsure = true;
          const unknown = sent.map((p) => [p.id, { ...from[p.id], saved: undefined }]);
          setCosts({ ...from, ...Object.fromEntries(unknown) }); // the server may hold either cost now
          const description = `We couldn't confirm that these costs were saved: ${namesOf(sent)}. Check them before you set them again.`;
          toast(costWarning({ title: "Costs not confirmed", description }));
        } else if (!state.closed) {
          ownedErrorToast(toast, err, () => ({
            title: "Failed to set costs",
            description: "Please try again.",
            variant: "error",
          }));
        }
      },
    );
  };

  // A choice only marks its row. The last one finishes the save the person already asked for.
  const answer = (id: string, chosen: CostEntry) => {
    const next = { ...costs, [id]: { ...costs[id], answer: chosen } };
    setCosts(next);
    if (openIn(next).length === 0 && toSend(next).some((p) => p.id === id)) save(next);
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
        onClickCapture={dropEarlyClick(state)}
        className="space-y-4"
      >
        <div ref={listRef} className="max-h-80 space-y-1.5 overflow-y-auto pr-1">
          {products.map((p) => {
            const entry = entryOf(p.id);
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
        {/* keeps its height after the last answer, so the buttons stay where they are */}
        {Object.values(costs).some((c) => c.ask) && (
          <p className="min-h-5 text-sm text-navy">
            {asked > 0 &&
              `${asked === 1 ? "1 cost needs" : `${asked} costs need`} an answer above.`}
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
