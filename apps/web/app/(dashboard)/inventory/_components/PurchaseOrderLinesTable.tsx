"use client";

import * as React from "react";
import { Plus, X } from "lucide-react";
import { formatMoney } from "@/lib/format";
import { Cost, CostField } from "@/components/cost/CostDisplay";
import { unitsLabel } from "@/lib/stock-label";
import { linePack, resolvePOLine, resolvePOLineAmounts } from "./purchase-orders-shared";
import {
  bulkChangeCost,
  bulkRemove,
  bulkSetCost,
  bulkSetQuantity,
  emptyEditLine,
  lineFloor,
  type EditLine,
} from "./purchase-orders-edit";
import { PurchaseOrderBulkBar, type CostKind } from "./PurchaseOrderBulkBar";
import { billLineUnit, unitWords } from "@routeflow/pricing";
import { PO_LINE_NOTE_MAX, type StockPositionItem } from "@routeflow/types";
import { POLineStock } from "./POLineStock";
import { gridCell, useGridNav } from "@/lib/use-grid-nav";

// U-3a: a PO line carries no per-product label yet, so this prints the default words.
const UW = unitWords();

export type CatalogProduct = {
  id: string;
  name: string;
  sku?: string;
  unitsPerBox?: number | null;
  /** The stock reader's on-hand figure, in pieces (absent when the read carries none). */
  currentStock?: number | string | null;
};

const inputCls =
  "w-full rounded border border-surface-border px-2 py-1.5 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500 disabled:bg-surface-raised disabled:text-navy/70";
/** A numeric input never shrinks below a readable width, whatever its cell does. */
const NUM_MIN = "min-w-[3.5rem]";
/** Stacked (< md) layout: a small visible caption above each control; md+ has a header row instead. */
const CELL_LABEL = "mb-0.5 block text-[11px] font-medium text-navy/60 md:hidden";
/** The same caption inline, for the stacked subtotal that sits beside the remove button. */
const INLINE_LABEL = "mr-1 text-[11px] font-medium text-navy/60 md:hidden";
/** md+: pick | product | qty | cost | subtotal | remove. Below md each line is a single stacked column. */
const ROW_COLS =
  "md:grid-cols-[1.25rem_minmax(0,1.6fr)_minmax(9rem,1.3fr)_minmax(6rem,0.9fr)_5rem_1.5rem] md:gap-3";

/**
 * The line table of the edit-purchase-order form (LANE-U step 6, web half). Controlled: the modal owns
 * `lines`. On a received order a line that has arrived is locked — its product can't change, it can't
 * be removed and its quantity can't drop below what arrived (a return is the only way out); extra
 * quantity and new lines stay outstanding. Boxed products show Boxes + Pieces and a cost per box, the
 * same shape the create form uses.
 *
 * MONEY: every subtotal and the running total route through `resolvePOLineAmounts(...).totalCost` —
 * the ONE `@routeflow/pricing` builder — and NEVER `qty * unitCost`. A boxed line's `unitCost` is the
 * per-piece figure at 4 dp, for costing only; multiplying it back by pieces is the exact defect #1199
 * fixed (1,000 cases of $11.00 read as $11,000.40, not $11,000.00). `resolvePOLine` below is used ONLY
 * for the display piece-count ("N pcs total"), never for money.
 */
export function PurchaseOrderLinesTable({
  lines,
  setLines,
  products,
  received,
  frozen,
  fallbackName,
  stock,
}: {
  lines: EditLine[];
  setLines: React.Dispatch<React.SetStateAction<EditLine[]>>;
  products: CatalogProduct[];
  /** The order is PARTIAL/RECEIVED — lines that have arrived are protected. */
  received: boolean;
  /** A supplier bill locks every line (the server refuses any change): all controls disabled. */
  frozen?: boolean;
  /** A line's product may be missing from the catalog list (archived) — name it from the order. */
  fallbackName: (line: EditLine) => string;
  /** W-1478: the stock read for these lines (the modal owns the hook, so this table stays pure). */
  stock?: {
    byId: Map<string, StockPositionItem>;
    reservedComplete?: boolean;
    loading: boolean;
    error: boolean;
    onRetry: () => void;
  };
}) {
  const gridNav = useGridNav();
  const productById = React.useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);
  const unitsPerBoxFor = (productId: string) =>
    Number(productById.get(productId)?.unitsPerBox ?? 0);

  const updateLine = (i: number, patch: Partial<EditLine>) =>
    setLines((l) => l.map((line, idx) => (idx === i ? { ...line, ...patch } : line)));
  // W-1991: the picked lines (by position) and the sentences about lines a bulk action left alone.
  const [picked, setPicked] = React.useState<ReadonlySet<number>>(new Set());
  const [skipped, setSkipped] = React.useState<string[]>([]);
  const pickedNow = new Set([...picked].filter((i) => i < lines.length));
  const choose = (next: Set<number>) => {
    setPicked(next);
    setSkipped([]);
  };
  const toggle = (i: number) =>
    choose(new Set(pickedNow.has(i) ? [...pickedNow].filter((p) => p !== i) : [...pickedNow, i]));
  const allPicked = lines.length > 0 && pickedNow.size === lines.length;
  const removeLine = (i: number) => {
    setLines((l) => l.filter((_, idx) => idx !== i));
    // a later line moves up one place: its tick goes with it
    setPicked(new Set([...pickedNow].filter((p) => p !== i).map((p) => (p > i ? p - 1 : p))));
  };
  const bulk = (done: ReturnType<typeof bulkRemove>, keep: boolean) => {
    setLines(done.lines);
    setSkipped(done.skipped);
    if (!keep) setPicked(new Set());
  };

  const costAction = (kind: CostKind, n: number) =>
    (kind === "cost" ? bulkSetCost : bulkChangeCost)(lines, pickedNow, n);

  const total = lines.reduce(
    (sum, l) => sum + resolvePOLineAmounts(l, linePack(l, unitsPerBoxFor(l.productId))).totalCost,
    0,
  );

  return (
    <fieldset disabled={frozen} className="m-0 min-w-0 border-0 p-0">
      <div className="mb-2 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <span className="text-sm font-semibold text-navy">Line Items</span>
          <label className="flex min-h-6 items-center gap-1.5 text-xs text-navy/70">
            <input
              type="checkbox"
              checked={allPicked}
              onChange={() => choose(allPicked ? new Set() : new Set(lines.map((_, i) => i)))}
            />
            Select all
          </label>
        </div>
        <button
          type="button"
          onClick={() => setLines((l) => [...l, emptyEditLine()])}
          className="flex items-center gap-1 rounded px-2 py-1 text-xs text-brand-600 hover:bg-brand-50 disabled:cursor-not-allowed disabled:opacity-60"
        >
          <Plus className="h-3 w-3" /> Add Row
        </button>
      </div>
      {pickedNow.size > 0 && (
        <PurchaseOrderBulkBar
          count={pickedNow.size}
          boxed={lines.some(
            (l, i) => pickedNow.has(i) && linePack(l, unitsPerBoxFor(l.productId)) > 1,
          )}
          onSetQuantity={(q) => bulk(bulkSetQuantity(lines, pickedNow, q, unitsPerBoxFor), true)}
          onCost={(kind, n) => bulk(costAction(kind, n), true)}
          previewCost={(kind, n) => {
            const done = costAction(kind, n).lines;
            return lines.flatMap((l, i) =>
              pickedNow.has(i)
                ? [
                    {
                      line: i + 1,
                      now: l.unitCost.trim(),
                      after: done[i] === l ? null : done[i].unitCost,
                    },
                  ]
                : [],
            );
          }}
          onRemove={() => bulk(bulkRemove(lines, pickedNow), false)}
          onClear={() => choose(new Set())}
        />
      )}
      {skipped.map((s) => (
        <p key={s} role="status" className="mb-2 text-xs text-amber-700">
          {s}
        </p>
      ))}
      {/* One grid per line, not a <table>: a table column can't stack, so at 390 the cost and
          boxes/pieces inputs were squeezed to ~28px (blank) and at 768 clipped. Below md each line is
          a card (product, qty, cost, then subtotal + remove); from md up the same cells sit in
          columns under a header row. `min-w-0` on every cell and a floor on each input keep a
          readable width at every viewport, and nothing forces the page wider. */}
      <div
        role="table"
        aria-label="Line items"
        className="rounded-lg border border-surface-border"
        {...gridNav}
      >
        <div
          role="row"
          className={`${ROW_COLS} hidden bg-surface-raised px-3 py-2 text-xs text-navy/70 md:grid`}
        >
          <span role="columnheader" aria-label="Select" />
          <span role="columnheader" className="font-medium">
            Product
          </span>
          <span role="columnheader" className="font-medium">
            Qty
          </span>
          <span role="columnheader" className="font-medium">
            Cost per {UW.pack.lower} / {UW.base.lower}
          </span>
          <span role="columnheader" className="text-right font-medium">
            Subtotal
          </span>
          <span role="columnheader" aria-label="Remove" />
        </div>
        <div role="rowgroup" className="divide-y divide-surface-border">
          {lines.map((line, i) => {
            const upb = linePack(line, unitsPerBoxFor(line.productId)); // B699: stored pack wins
            const isBoxed = upb > 1;
            const locked = received && !!line.id && line.received > 0;
            // A stored line that states its own unit keeps its product (the API answers 409 otherwise).
            const keepsProduct = !!line.id && billLineUnit({ unitLabel: line.unitLabel }).stated;
            const { qty, unitCost } = resolvePOLine(line, upb);
            const subtotal = resolvePOLineAmounts(line, upb).totalCost;
            return (
              <div
                role="row"
                key={line.id ?? `new-${i}`}
                className={`${ROW_COLS} grid gap-3 p-3 md:items-start`}
              >
                <div role="cell" className="min-w-0">
                  <label className="flex h-6 w-6 items-center justify-center">
                    <input
                      type="checkbox"
                      aria-label={`Select line ${i + 1}`}
                      checked={pickedNow.has(i)}
                      onChange={() => toggle(i)}
                    />
                  </label>
                </div>
                <div role="cell" className="min-w-0">
                  <select
                    aria-label="Product"
                    value={line.productId}
                    disabled={locked || keepsProduct}
                    onChange={(e) =>
                      updateLine(i, { productId: e.target.value, packSize: null, note: undefined })
                    }
                    className={inputCls}
                  >
                    <option value="">Select…</option>
                    {!productById.has(line.productId) && line.productId && (
                      <option value={line.productId}>{fallbackName(line)}</option>
                    )}
                    {products.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                        {p.sku ? ` (${p.sku})` : ""}
                      </option>
                    ))}
                  </select>
                  {line.productId && stock && (
                    <POLineStock
                      item={stock.byId.get(line.productId)}
                      livePack={unitsPerBoxFor(line.productId)}
                      loading={stock.loading}
                      error={stock.error}
                      onRetry={stock.onRetry}
                      reservedComplete={stock.reservedComplete}
                      thisCost={unitCost}
                    />
                  )}
                  {keepsProduct && (
                    <p className="mt-0.5 text-[10px] text-navy/50">
                      To change the product on this line, remove the line and add a new one.
                    </p>
                  )}
                  {locked && (
                    <p className="mt-0.5 text-[10px] text-navy/50">
                      Received: {isBoxed ? unitsLabel(line.received, upb) : line.received}
                    </p>
                  )}
                </div>
                <div role="cell" className="min-w-0">
                  <span aria-hidden="true" className={CELL_LABEL}>
                    {isBoxed ? `${UW.pack.other} + ${UW.base.lowerOther}` : "Qty"}
                  </span>
                  {isBoxed ? (
                    <div className="flex items-center gap-1">
                      <input
                        type="number"
                        min={0}
                        step={1}
                        title={UW.pack.other}
                        aria-label={UW.pack.other}
                        value={line.boxes}
                        onChange={(e) => updateLine(i, { boxes: e.target.value })}
                        {...gridCell(i, 1)}
                        className={`${inputCls} ${NUM_MIN}`}
                      />
                      <span className="text-navy/30">+</span>
                      <input
                        type="number"
                        min={0}
                        max={upb - 1}
                        step={1}
                        title={`Extra ${UW.base.lowerOther}`}
                        aria-label={`Extra ${UW.base.lowerOther}`}
                        value={line.pieces}
                        onChange={(e) => updateLine(i, { pieces: e.target.value })}
                        className={`${inputCls} ${NUM_MIN}`}
                      />
                    </div>
                  ) : (
                    <input
                      type="number"
                      min={locked ? lineFloor(line) : 0.001}
                      step={0.001}
                      aria-label="Quantity"
                      value={line.qty}
                      onChange={(e) => updateLine(i, { qty: e.target.value })}
                      {...gridCell(i, 1)}
                      className={`${inputCls} ${NUM_MIN}`}
                    />
                  )}
                  {isBoxed && (
                    <p className="mt-0.5 text-[10px] text-navy/50">
                      {UW.pack.lowerOther} + {UW.base.short.other} · {qty} {UW.baseShortFor(qty)}{" "}
                      total
                    </p>
                  )}
                </div>
                <div role="cell" className="min-w-0">
                  <span aria-hidden="true" className={CELL_LABEL}>
                    Cost per {isBoxed ? UW.pack.lower : UW.base.lower}
                  </span>
                  <CostField
                    value={Number(line.unitCost) ? line.unitCost : ""}
                    label={`Cost, line ${i + 1}`}
                  >
                    <input
                      type="number"
                      min={0}
                      step={0.0001}
                      title={`Cost per ${isBoxed ? UW.pack.lower : UW.base.lower}`}
                      aria-label={`Cost per ${isBoxed ? UW.pack.lower : UW.base.lower}`}
                      value={line.unitCost}
                      onChange={(e) => updateLine(i, { unitCost: e.target.value, costTyped: true })}
                      {...gridCell(i, 2)}
                      className={`${inputCls} ${NUM_MIN}`}
                    />
                  </CostField>
                  <p className="mt-0.5 text-[10px] text-navy/50">
                    per {isBoxed ? UW.pack.lower : UW.base.lower}
                  </p>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 md:contents">
                  <div role="cell" className="min-w-0 break-words md:text-right md:text-navy/70">
                    <span aria-hidden="true" className={INLINE_LABEL}>
                      Subtotal
                    </span>
                    <span className="text-sm text-navy/70">
                      {subtotal > 0 ? <Cost>{formatMoney(subtotal)}</Cost> : "—"}
                    </span>
                  </div>
                  <div role="cell" className="md:text-right">
                    {!locked && (
                      <button
                        type="button"
                        aria-label="Remove line"
                        onClick={() => removeLine(i)}
                        disabled={lines.length === 1}
                        className="rounded p-1 text-navy/30 hover:bg-red-50 hover:text-red-500 disabled:opacity-30"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                </div>
                <div role="cell" className="col-span-full min-w-0">
                  {!line.id ? null : line.note === undefined ? (
                    <button
                      type="button"
                      onClick={() => updateLine(i, { note: "" })}
                      aria-label={`Add note to line ${i + 1}`}
                      className="rounded px-1 py-0.5 text-xs text-brand-600 hover:bg-brand-50 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      Add note
                    </button>
                  ) : (
                    <>
                      <label
                        htmlFor={`po-line-note-${i}`}
                        className="mb-0.5 block text-[11px] font-medium text-navy/60"
                      >
                        Internal note
                      </label>
                      <input
                        id={`po-line-note-${i}`}
                        type="text"
                        autoFocus={line.note === ""}
                        maxLength={PO_LINE_NOTE_MAX}
                        aria-label={`Internal note for line ${i + 1}`}
                        aria-describedby={`po-line-note-hint-${i}`}
                        placeholder="For your team, e.g. check dates on arrival"
                        value={line.note}
                        onChange={(e) => updateLine(i, { note: e.target.value })}
                        className={inputCls}
                      />
                      <p id={`po-line-note-hint-${i}`} className="mt-0.5 text-[10px] text-navy/50">
                        Not printed on the PO sent to the supplier.
                      </p>
                      {line.note.length >= 450 && (
                        <p className="text-right text-[10px] text-navy/50">
                          {line.note.length}/{PO_LINE_NOTE_MAX}
                        </p>
                      )}
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        <div className="flex items-center justify-between border-t border-surface-border bg-surface-raised/50 px-3 py-2">
          <span className="text-xs font-medium text-navy/70">Total</span>
          <span className="text-sm font-semibold text-navy">
            <Cost>{formatMoney(total)}</Cost>
          </span>
        </div>
      </div>
    </fieldset>
  );
}
