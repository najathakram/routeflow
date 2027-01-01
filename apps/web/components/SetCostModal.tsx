"use client";

import * as React from "react";
import { Button, Modal, useToast } from "@routeflow/ui/web";
import { useSetCostBasis } from "@/lib/api/inventory";
import { unitsLabel } from "@/lib/stock-label";
import { costPerSellingUnit, pieceCostFromSellingUnit } from "@routeflow/pricing";
import { formatMoney } from "@/lib/format";
import {
  costFields,
  costAskOf,
  costSizes,
  pieceCostOf,
  pieceMoney,
  sizeOf,
  type CostEntry,
} from "@/lib/cost-entry";
import { useProductUnits, useUnitsEnabled } from "@/lib/api/product-units";
import { outcomeUnknown } from "@/lib/credit-note-error-copy";
import { costWarning, dropEarlyClick, useCostSave } from "@/lib/use-cost-save";
import { UnitCostInput } from "./UnitCostInput";
import { Cost, useCostDisplay } from "./cost/CostDisplay";
import { ConfirmDialog } from "./ConfirmDialog";
import { HiddenCost } from "./HiddenCost";
import { useMaySeeCost } from "@/lib/api/my-permissions";

/**
 * Minimal shape `SetCostModal` needs to render and submit. Satisfied
 * structurally by both the Inventory Stock tab's `StockItem` and the product
 * detail page's `ApiProduct` (after normalizing `averageCost` to a number).
 */
export interface CostBasisTarget {
  id: string;
  name: string;
  unit: string;
  /** PIECES (system-wide stock unit) — render via `unitsLabel`, never next to `unit`. */
  currentStock: number;
  unitsPerBox?: number | null;
  packLabel?: string | null;
  baseUnitLabel?: string | null;
  averageCost: number | null;
  /** Said by the server to a person who may not see the cost: is one saved? Absent from an older API. */
  hasCost?: boolean;
}

/**
 * Sets a product's average cost basis. This is the ONLY sanctioned way to
 * change a cost — the mutation always writes an audited COST_BASIS stock
 * movement server-side, so a raw editable cost field elsewhere would bypass
 * the audit trail. Shared by the Inventory Stock tab (table row + search
 * suggestions) and the product detail page's "Stock & Cost" card.
 */
export function SetCostModal({ item, onClose }: { item: CostBasisTarget; onClose: () => void }) {
  const setCostBasis = useSetCostBasis();
  const { toast } = useToast();
  const { shown: costShown } = useCostDisplay();
  const maySeeCost = useMaySeeCost();
  const boxed = Number(item.unitsPerBox ?? 0) > 1;
  const unitsEnabled = useUnitsEnabled();
  const ladder = useProductUnits(item.id, unitsEnabled);
  const sizes = costSizes(item, (unitsEnabled && ladder.data) || [], item.averageCost);
  // The stored cost in one size: a box to the cent (10.00, not 9.9996), a piece as stored. Untouched, it saves as stored.
  const storedIn = (per: string): CostEntry => {
    // Costs hidden: the field opens empty, so the stored cost is never put in front of a customer
    if (item.averageCost == null || !costShown) return { figure: "", per };
    const size = sizeOf({ figure: "", per }, sizes);
    return {
      figure: size.factor > 1 ? (size.cost ?? 0).toFixed(2) : String(item.averageCost),
      per: size.ref,
      stored: Number(item.averageCost),
    };
  };
  const [entry, setEntry] = React.useState<CostEntry>(() => storedIn("pack"));
  // W-2159: an unboxed product's cost is per piece; a box cost is entered as box / pieces and never sets the pack.
  const [boxMode, setBoxMode] = React.useState(false);
  const [boxCost, setBoxCost] = React.useState("");
  const [boxCount, setBoxCount] = React.useState("");
  const [tried, setTried] = React.useState(false);
  const countOk = /^\d+$/.test(boxCount) && Number(boxCount) >= 2 && Number(boxCount) <= 1000;
  const boxPerPiece = pieceCostFromSellingUnit(boxCost, countOk ? Number(boxCount) : null);
  const [notes, setNotes] = React.useState("");
  const [applyToLots, setApplyToLots] = React.useState(false);
  // W-3902: a person who can't see the saved cost is asked once before it is replaced.
  const withheld = !maySeeCost && item.averageCost == null;
  const [asking, setAsking] = React.useState(false);
  const agreed = React.useRef(false);
  const form = React.useRef<HTMLFormElement>(null);

  const packWord = sizes.find((s) => s.ref === "pack")?.label.toLowerCase() ?? "box";
  const notSaved = {
    title: "Cost not saved",
    description: `The new cost of ${item.name} was not saved. Open Set cost again and choose per ${packWord} or per piece.`,
  };
  const state = useCostSave(entry.ask ? notSaved : null);
  React.useLayoutEffect(() => {
    if (entry.ask) state.askedAt = performance.now();
  }, [entry.ask, state]);
  const askReplace = (open: boolean) => {
    state.askedAt = performance.now(); // other buttons come under the pointer, both ways
    setAsking(open);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (boxMode && (!countOk || boxCost === "")) {
      setTried(true);
      return;
    }
    save(entry);
  };

  const save = (typed: CostEntry) => {
    if (state.sending) return;
    if (withheld && item.hasCost !== false && !agreed.current) return askReplace(true);
    state.sending = true;
    const e = typed.answer ?? typed;
    const perPiece = boxMode ? boxPerPiece : pieceCostOf(e, sizes);
    // The promise also answers once the window is closed; the callbacks of `mutate` don't.
    setCostBasis
      .mutateAsync({
        productId: item.id,
        ...(boxMode ? { unitCost: perPiece } : costFields(e, sizes)),
        notes: notes || undefined,
        applyToLots: applyToLots || undefined,
      })
      .then(
        (saved: { sizeChanged?: boolean }) => {
          toast({
            title: "Cost basis set",
            description: `${item.name} now carries a unit cost of $${perPiece.toFixed(4)} per piece.${
              saved?.sizeChanged
                ? ` The size changed while you were typing, so ${pieceMoney(Number(e.figure))} was saved for the ${e.factor} pieces you saw.`
                : ""
            }`,
            variant: "success",
          });
          if (!state.closed) onClose(); // still `sending`: nothing is left to say
        },
        (err: unknown) => {
          state.sending = false;
          state.unsure ||= outcomeUnknown(err);
          if (outcomeUnknown(err)) {
            const description = `We couldn't confirm that the cost of ${item.name} was saved. Check it before you set it again.`;
            return void toast(costWarning({ title: "Cost not confirmed", description }));
          }
          const ask = costAskOf(err);
          if (ask) state.unsure = false;
          if (state.closed) return void (ask && toast(costWarning(notSaved))); // any other error is toasted app-wide
          if (ask) return setEntry({ ...e, ask, confirmed: undefined });
          toast({
            title: "Failed to set cost",
            description: "Please try again.",
            variant: "error",
          });
        },
      );
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={`Set cost basis — ${item.name}`}
      description="Manually sets the average cost. This is recorded as an audited cost-basis adjustment; future purchases keep updating the average from here."
    >
      <form
        ref={form}
        onSubmit={handleSubmit}
        onClickCapture={dropEarlyClick(state)}
        className="space-y-4"
      >
        <div>
          {boxMode ? (
            <>
              <label className="mb-1 block text-xs text-navy" htmlFor="set-cost-box">
                Box cost ($) *
              </label>
              <input
                id="set-cost-box"
                required
                autoFocus
                type="number"
                min={0}
                step={0.0001}
                value={boxCost}
                onChange={(e) => setBoxCost(e.target.value)}
                className="w-full rounded border border-surface-border px-3 py-2 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
                placeholder="0.00"
              />
              <label className="mb-1 mt-2 block text-xs text-navy" htmlFor="set-cost-count">
                Pieces in the box *
              </label>
              <input
                id="set-cost-count"
                required
                type="number"
                min={2}
                max={1000}
                step={1}
                value={boxCount}
                onChange={(e) => setBoxCount(e.target.value)}
                className="w-full rounded border border-surface-border px-3 py-2 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
              />
              <p
                className="mt-1 text-xs text-navy/70"
                data-testid="cost-per-piece"
                aria-live="polite"
              >
                {countOk &&
                  boxCost !== "" &&
                  `$${boxPerPiece.toFixed(2)} per piece ($${Number(boxCost).toFixed(2)} ÷ ${boxCount}). Pack size stays as it is.`}
              </p>
              {tried && !countOk && (
                <p role="alert" className="mt-1 text-xs text-red-600">
                  Enter a whole number of pieces, from 2 to 1000.
                </p>
              )}
              <button
                type="button"
                className="mt-2 text-xs text-brand-600 underline"
                onClick={() => {
                  setBoxMode(false);
                  setTried(false);
                }}
              >
                Back to cost per piece
              </button>
            </>
          ) : (
            <>
              <UnitCostInput
                label={(size) => `Cost per ${size} ($) *`}
                required
                autoFocus
                placeholder="0.0000"
                sizes={sizes}
                entry={entry}
                // Changing only the size of an untouched field shows the stored cost in that size.
                onChange={(next) =>
                  setEntry(
                    next.per !== entry.per && entry.stored !== undefined
                      ? storedIn(next.per)
                      : next,
                  )
                }
                onAnswer={(answer) => {
                  setEntry({ ...entry, answer });
                  save({ ...entry, answer });
                }}
                busy={setCostBasis.isPending}
              />
              {!boxed && (
                <button
                  type="button"
                  className="mt-1 text-xs text-brand-600 underline"
                  onClick={() => setBoxMode(true)}
                >
                  I have a box cost
                </button>
              )}
            </>
          )}
          <p className="mt-1 text-xs text-navy/70">
            {(!withheld || item.hasCost === undefined) && "Current: "}
            {item.averageCost != null ? (
              <Cost>
                {boxed
                  ? `${formatMoney(costPerSellingUnit(item.averageCost, item.unitsPerBox))} per box`
                  : `$${Number(item.averageCost).toFixed(4)}`}
              </Cost>
            ) : maySeeCost ? (
              "none"
            ) : item.hasCost !== undefined ? (
              item.hasCost ? (
                "A cost is saved. You can't see the amount."
              ) : (
                "No cost saved yet"
              )
            ) : (
              <HiddenCost />
            )}{" "}
            · Stock: {unitsLabel(item.currentStock, item.unitsPerBox, item.unit)}
          </p>
        </div>
        <div>
          <label className="mb-1 block text-xs text-navy">Notes</label>
          <textarea
            rows={2}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="e.g. opening cost basis from supplier price list"
            className="w-full resize-none rounded border border-surface-border px-3 py-2 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
        </div>
        <label className="flex items-center gap-2 text-sm text-navy/70">
          <input
            type="checkbox"
            checked={applyToLots}
            onChange={(e) => setApplyToLots(e.target.checked)}
          />
          Also rewrite open stock lots (FIFO/LIFO products)
        </label>
        <div className="flex justify-end gap-2 pt-2">
          <Button variant="secondary" type="button" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={setCostBasis.isPending}>
            Set cost
          </Button>
        </div>
        {/* Inside the form, so its early clicks are dropped too */}
        <ConfirmDialog
          open={asking}
          title="Replace the saved cost? An admin can put the old one back."
          description=""
          confirmLabel="Replace cost"
          cancelLabel="Keep the saved cost"
          onConfirm={() => {
            agreed.current = true;
            askReplace(false);
            save(entry);
          }}
          onClose={() => {
            if (performance.now() - state.askedAt < 600) return; // a double click's second press, beside the question
            askReplace(false);
            setTimeout(() => form.current?.querySelector("input")?.focus());
          }}
        />
      </form>
    </Modal>
  );
}
