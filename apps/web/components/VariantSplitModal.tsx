"use client";

import * as React from "react";
import Link from "next/link";
import { X, ArrowRightLeft, Search, CheckCircle2, AlertCircle, Plus } from "lucide-react";
import { Button, useToast, cn } from "@routeflow/ui/web";
import { normalizeBoxesPieces, roundUnitCost, unitWords } from "@routeflow/pricing";
import { isPrefixOnly, stripParentPrefix } from "@routeflow/types";
import { useProduct, type CostingMethod } from "@/lib/api/products";
import {
  useAssignToVariants,
  type VariantAssignmentInput,
  type VariantAssignResult,
} from "@/lib/api/variant-assign";
import { safeTextErrorCopy } from "@/lib/safe-text-error-copy";
import { localToastForSafeTextRefusal } from "@/lib/local-error-toast";

/**
 * Move stock from a generic parent product to its variants — partial or
 * complete, existing variants and/or ones created inline. ONE reusable
 * component; every entry point (product detail, inventory Stock tab,
 * vendor-bill line) renders this exact modal so behaviour never diverges.
 *
 * Hand-rolled overlay (not the shared `Modal` from `@routeflow/ui/web`,
 * which caps at `max-w-lg`) — same convention as `GroupAsVariantsModal.tsx`,
 * the closest existing precedent for a multi-row split form.
 *
 * "Unassigned stock" is not new state — it's simply the parent's own
 * `currentStock`. The `pool` prop is just this session's assignable ceiling;
 * it defaults to that stock figure, but the vendor-bill entry point passes
 * just the qty received on that particular line instead, so the split UI
 * reflects what's on THIS bill rather than any other unassigned stock
 * already sitting on the parent.
 */

/**
 * Minimal parent shape this modal needs. Satisfied by the product detail
 * page's `ApiProduct`, the inventory Stock tab's row type, and a vendor-bill
 * line's mapped product (once the caller adds averageCost/unitsPerBox/
 * costingMethod alongside the line's own id/name/currentStock).
 */
interface VariantSplitParent {
  id: string;
  name: string;
  currentStock: number;
  averageCost?: string | number | null;
  unitsPerBox?: number | null;
  costingMethod?: CostingMethod;
}

/**
 * One of the parent's existing children, as embedded on `GET /products/:id`
 * (`ProductsService.findOne` includes the full `variants` relation).
 */
interface VariantChild {
  id: string;
  name: string;
  sku?: string | null;
  variantName?: string | null;
  currentStock: number;
  isActive?: boolean;
}

interface RowState {
  /** Used when the parent isn't boxed (unitsPerBox <= 1). */
  qty: number;
  /** Used when the parent IS boxed. */
  boxes: number;
  pieces: number;
  costEnabled: boolean;
  /** Raw text of the per-row cost override input. */
  cost: string;
}

const EMPTY_ROW: RowState = { qty: 0, boxes: 0, pieces: 0, costEnabled: false, cost: "" };

/** The API takes at most this many assignments in one split (`VariantAssignDto`). */
const MAX_ASSIGNMENTS = 100;

/** A refused new-name row: the message, and which of its inputs it is about. */
interface NewRowError {
  msg: string;
  field: "name" | "qty";
}

/** A not-yet-created variant: its name lives here, its quantity and cost in `rows[id]`. */
interface NewNameRow {
  id: string;
  name: string;
}

interface VariantSplitModalProps {
  parent: VariantSplitParent;
  /** Assignable ceiling for this session — defaults to the parent's own
   *  `currentStock` ("unassigned stock"). */
  pool?: number;
  onClose: () => void;
  /** Fired when the operator DISMISSES the success view — not the instant the
   *  assignment lands. Entry points close the modal from this callback, so
   *  firing it on the response would unmount the modal in the same React tick
   *  as `setResult`, and the success view (with its movements link) would
   *  never paint. Cache invalidation is the mutation hook's job, so nothing
   *  needs this any earlier. */
  onSuccess?: (result: VariantAssignResult) => void;
}

export function VariantSplitModal({ parent, pool, onClose, onSuccess }: VariantSplitModalProps) {
  const { toast } = useToast();
  const w = unitWords();
  const { data: parentDetail, isLoading: loadingVariants } = useProduct(parent.id);
  const assignToVariants = useAssignToVariants({ localErrorToast: localToastForSafeTextRefusal });

  // ACTIVE children only. `GET /products/:id` includes deactivated variants
  // too (it only sorts `isActive desc`), and the server rejects an inactive
  // target — offering one here would just be a row that 400s, or worse, look
  // like a valid home for stock that no sellable surface would ever show.
  const variants: VariantChild[] = React.useMemo(
    () =>
      ((parentDetail as { variants?: VariantChild[] } | undefined)?.variants ?? []).filter(
        (v) => v.isActive !== false,
      ),
    [parentDetail],
  );

  const unitsPerBox = Number(parent.unitsPerBox ?? 0);
  const isBoxed = unitsPerBox > 1;
  const isStandardParent = parent.costingMethod === "STANDARD";
  const parentUnitCost =
    parent.averageCost != null && parent.averageCost !== "" ? Number(parent.averageCost) : null;
  const totalPool = pool ?? (Number(parent.currentStock) || 0);

  const [search, setSearch] = React.useState("");
  const [rows, setRows] = React.useState<Record<string, RowState>>({});
  const [newNames, setNewNames] = React.useState<NewNameRow[]>([{ id: "new-1", name: "" }]);
  const nextNewId = React.useRef(2);
  /** Plain refusal per new-name row id, from the client checks at submit. */
  const [newErrors, setNewErrors] = React.useState<Record<string, NewRowError | undefined>>({});
  const [result, setResult] = React.useState<VariantAssignResult | null>(null);

  /** Looks up a row's quantity/cost state — existing variants and new-name rows share `rows`. */
  const getRow = React.useCallback((id: string): RowState => rows[id] ?? EMPTY_ROW, [rows]);

  const rowQty = React.useCallback(
    (row: RowState): number =>
      isBoxed
        ? normalizeBoxesPieces({ boxes: row.boxes, pieces: row.pieces, unitsPerBox }).qty
        : Math.max(0, Math.trunc(row.qty)),
    [isBoxed, unitsPerBox],
  );

  const assignedTotal = Object.values(rows).reduce((sum, r) => sum + rowQty(r), 0);
  const remaining = Math.max(0, totalPool - assignedTotal);

  /**
   * Clamp one row's candidate quantity to what's left once every OTHER row's
   * current assignment is subtracted from the pool — the live
   * "over-assignment is blocked" rule.
   */
  const clampFor = React.useCallback(
    (rowId: string, candidateQty: number): number => {
      const others = Object.entries(rows).reduce(
        (sum, [id, r]) => (id === rowId ? sum : sum + rowQty(r)),
        0,
      );
      const available = Math.max(0, totalPool - others);
      return Math.min(Math.max(0, Math.trunc(candidateQty)), available);
    },
    [rows, rowQty, totalPool],
  );

  const applyRow = (id: string, patch: Partial<RowState>) => {
    setRows((prev) => ({ ...prev, [id]: { ...(prev[id] ?? EMPTY_ROW), ...patch } }));
    setNewErrors((prev) => (prev[id] ? { ...prev, [id]: undefined } : prev));
  };

  const setNewName = (id: string, name: string) => {
    setNewNames((prev) => prev.map((r) => (r.id === id ? { ...r, name } : r)));
    setNewErrors((prev) => (prev[id] ? { ...prev, [id]: undefined } : prev));
  };
  const addNewName = () => {
    const id = `new-${nextNewId.current++}`;
    setNewNames((prev) => [...prev, { id, name: "" }]);
  };
  const removeNewName = (id: string) => {
    setNewNames((prev) => prev.filter((r) => r.id !== id));
    setRows((prev) => Object.fromEntries(Object.entries(prev).filter(([k]) => k !== id)));
    setNewErrors((prev) => ({ ...prev, [id]: undefined }));
  };

  const setRowBoxesPieces = (id: string, boxes: number, pieces: number) => {
    const candidate = normalizeBoxesPieces({ boxes, pieces, unitsPerBox }).qty;
    const clamped = clampFor(id, candidate);
    const normalized = normalizeBoxesPieces({ qty: clamped, unitsPerBox });
    applyRow(id, { boxes: normalized.boxes ?? 0, pieces: normalized.pieces ?? 0 });
  };

  const setRowQty = (id: string, qty: number) => {
    applyRow(id, { qty: clampFor(id, qty) });
  };

  const visibleVariants = React.useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return variants;
    return variants.filter((v) => {
      const label = (v.variantName ?? v.name ?? "").toLowerCase();
      return label.includes(q) || (v.sku ?? "").toLowerCase().includes(q);
    });
  }, [variants, search]);

  const buildAssignments = (): VariantAssignmentInput[] => {
    const out: VariantAssignmentInput[] = [];

    const addRow = (
      row: RowState,
      target: { productId: string } | { newVariant: { name: string } },
    ) => {
      const qty = rowQty(row);
      if (qty <= 0) return;
      const entry: VariantAssignmentInput = { ...target };
      if (isBoxed) {
        entry.boxes = row.boxes;
        entry.pieces = row.pieces;
      } else {
        entry.qty = qty;
      }
      if (!isStandardParent && row.costEnabled && row.cost.trim() !== "") {
        const c = Number(row.cost);
        if (Number.isFinite(c) && c >= 0) entry.unitCostOverride = roundUnitCost(c);
      }
      out.push(entry);
    };

    for (const v of variants) {
      const row = rows[v.id];
      if (row) addRow(row, { productId: v.id });
    }

    for (const n of newNames) {
      const trimmedName = n.name.trim();
      if (trimmedName) addRow(rows[n.id] ?? EMPTY_ROW, { newVariant: { name: trimmedName } });
    }

    return out;
  };

  /** A new-name row the operator has started: a name, or a quantity with no name. */
  const namedNewRows = newNames.filter((n) => n.name.trim() !== "");
  const canSubmit =
    totalPool > 0 && (assignedTotal > 0 || namedNewRows.length > 0) && !assignToVariants.isPending;

  /** Refusals for the new-name rows, by row id. A completely empty row is ignored. */
  const checkNewNames = (): Record<string, NewRowError> => {
    const errors: Record<string, NewRowError> = {};
    const seen = new Set<string>();
    // The server refuses a taken name with text only (no index, no code), so the row is marked here.
    // Turned-off children count as taken too; true = an active one holds the name.
    const takenNames = new Map<string, boolean>();
    // The server's key: the bare label (parent prefix stripped), whitespace collapsed, case-folded.
    const nameKey = (x: string) =>
      stripParentPrefix(x.trim(), parent.name).replace(/\s+/g, " ").trim().toLowerCase();
    for (const v of (parentDetail as { variants?: VariantChild[] } | undefined)?.variants ?? []) {
      for (const x of [v.variantName, v.name]) {
        const taken = nameKey(x ?? "");
        if (taken) takenNames.set(taken, takenNames.get(taken) || v.isActive !== false);
      }
    }
    for (const n of newNames) {
      const key = nameKey(n.name);
      const qty = rowQty(rows[n.id] ?? EMPTY_ROW);
      const refuse = (msg: string, field: NewRowError["field"] = "name") => {
        errors[n.id] = { msg, field };
      };
      if (!key) {
        if (qty > 0) refuse("Enter a name for this quantity.");
        continue;
      }
      const active = takenNames.get(key);
      if (isPrefixOnly(n.name, parent.name)) {
        refuse(
          "A variant name can't be just the product name. Type what makes it different, such as a flavor or size.",
        );
      } else if (seen.has(key)) refuse("This name is already in the list. Use one row per name.");
      else if (active === true) {
        refuse("This product already has this variant. Enter the quantity on its row above.");
      } else if (active === false) {
        refuse(
          "A turned-off variant already has this name. Turn it back on from the product page, or use another name.",
        );
      } else if (qty <= 0) refuse("Enter a quantity for this name.", "qty");
      seen.add(key);
    }
    return errors;
  };

  const handleSubmit = async () => {
    if (!canSubmit) return;
    const errors = checkNewNames();
    setNewErrors(errors);
    const first = newNames.find((n) => errors[n.id]);
    if (first) {
      document.getElementById(`${first.id}-${errors[first.id].field}`)?.focus();
      return;
    }
    const assignments = buildAssignments();
    if (assignments.length === 0) return;
    const over = assignments.length - MAX_ASSIGNMENTS;
    if (over > 0) {
      toast({
        title: "Too many rows",
        description: `One split takes up to ${MAX_ASSIGNMENTS} rows. Remove ${over}, then assign again.`,
        variant: "error",
      });
      return;
    }
    try {
      const res = await assignToVariants.mutateAsync({
        parentProductId: parent.id,
        assignments,
      });
      const movedQty = res.assignments.reduce((s, a) => s + Number(a.qty), 0);
      toast({
        title: `Assigned ${res.assignments.length} variant${res.assignments.length === 1 ? "" : "s"}`,
        description: `${movedQty} ${w.baseShortFor(movedQty)} moved off "${parent.name}".`,
        variant: "success",
      });
      setResult(res);
    } catch (err: any) {
      // Only the formula-led refusal is ours; any other error already reached the global toast.
      const copy = safeTextErrorCopy(err);
      if (copy) toast({ title: "Couldn't assign stock", description: copy, variant: "error" });
    }
  };

  // ─── Success view ─────────────────────────────────────────────────────────
  if (result) {
    const movedQty = result.assignments.reduce((s, a) => s + Number(a.qty), 0);
    /** Dismissing the success view is what closes the modal — only then does
     *  the entry point get told the split happened. */
    const handleDone = () => {
      onSuccess?.(result);
      onClose();
    };
    return (
      <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/50 p-4">
        <div className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl bg-white shadow-xl">
          <div className="flex items-center justify-between border-b border-surface-border px-6 py-4">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="h-5 w-5 text-success" />
              <h2 className="text-base font-semibold text-navy">Stock assigned</h2>
            </div>
            <button
              type="button"
              onClick={handleDone}
              className="rounded p-1 text-navy/70 hover:bg-surface-raised hover:text-navy"
            >
              <X size={18} />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto px-6 py-4">
            <p className="mb-4 text-sm text-navy/70">
              Moved {movedQty} {w.baseShortFor(movedQty)} off{" "}
              <span className="font-medium text-navy">{parent.name}</span> into{" "}
              {result.assignments.length} variant{result.assignments.length === 1 ? "" : "s"}.{" "}
              {result.parentRemaining} remain unassigned.
            </p>

            <div className="overflow-x-auto rounded-lg border border-surface-border">
              <table className="min-w-[420px] w-full text-sm">
                <thead>
                  <tr className="border-b border-surface-border bg-surface-raised text-left">
                    <th className="px-3 py-2 text-xs font-semibold uppercase tracking-wide text-navy/70">
                      Variant
                    </th>
                    <th className="px-3 py-2 text-right text-xs font-semibold uppercase tracking-wide text-navy/70">
                      Qty
                    </th>
                    <th className="px-3 py-2 text-right text-xs font-semibold uppercase tracking-wide text-navy/70">
                      Unit cost
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-surface-border">
                  {result.assignments.map((a) => (
                    <tr key={a.productId}>
                      <td className="px-3 py-2 text-navy">
                        {a.variantName}
                        {a.created && (
                          <span className="ml-1.5 text-[10px] font-medium uppercase tracking-wide text-brand-600">
                            new
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-navy">
                        {a.qty}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-navy">
                        ${Number(a.unitCost).toFixed(4)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="mt-3">
              <Link
                href={`/inventory/movements?reference=${encodeURIComponent(result.reference)}`}
                className="text-sm text-brand-600 hover:text-brand-700 hover:underline"
              >
                View the movements this split wrote →
              </Link>
            </div>
          </div>

          <div className="flex items-center justify-end gap-2 border-t border-surface-border px-6 py-4">
            <Button onClick={handleDone}>Done</Button>
          </div>
        </div>
      </div>
    );
  }

  // ─── Form view ────────────────────────────────────────────────────────────
  return (
    <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/50 p-4">
      <div className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-surface-border px-6 py-4">
          <div className="flex items-center gap-2">
            <ArrowRightLeft className="h-5 w-5 text-brand-500" />
            <div>
              <h2 className="text-base font-semibold text-navy">Assign to variants</h2>
              <p className="text-xs text-navy/70">{parent.name}</p>
            </div>
          </div>
          <div className="flex items-center gap-3">
            <span
              className={cn(
                "whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-semibold tabular-nums",
                remaining > 0 ? "bg-brand-50 text-brand-700" : "bg-surface-raised text-navy/70",
              )}
            >
              Remaining: {remaining}
            </span>
            <button
              type="button"
              onClick={onClose}
              className="rounded p-1 text-navy/70 hover:bg-surface-raised hover:text-navy"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-4">
          {totalPool <= 0 && (
            <div className="mb-3 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-800">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>Nothing unassigned to split — there is no pool to draw from right now.</span>
            </div>
          )}

          <div className="mb-3 flex items-center gap-2 rounded-lg border border-surface-border bg-white px-2.5 py-1.5">
            <Search className="h-3.5 w-3.5 shrink-0 text-navy/70" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search variants…"
              className="flex-1 bg-transparent text-sm text-navy placeholder:text-navy/30 focus:outline-none"
            />
          </div>

          <div className="overflow-x-auto rounded-lg border border-surface-border">
            <table className="min-w-[420px] w-full text-sm">
              <thead>
                <tr className="border-b border-surface-border bg-surface-raised text-left">
                  <th className="px-3 py-2 text-xs font-semibold uppercase tracking-wide text-navy/70">
                    Variant
                  </th>
                  <th className="px-3 py-2 text-xs font-semibold uppercase tracking-wide text-navy/70">
                    Qty to assign
                  </th>
                  {!isStandardParent && (
                    <th className="px-3 py-2 text-xs font-semibold uppercase tracking-wide text-navy/70">
                      Cost
                    </th>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-surface-border">
                {visibleVariants.length === 0 && loadingVariants ? (
                  <tr>
                    <td colSpan={3} className="px-3 py-3 text-xs text-navy/70">
                      Loading variants…
                    </td>
                  </tr>
                ) : visibleVariants.length === 0 ? (
                  <tr>
                    <td colSpan={3} className="px-3 py-3 text-xs text-navy/70">
                      {search.trim() ? "No matches." : "No variants yet — add one below."}
                    </td>
                  </tr>
                ) : (
                  visibleVariants.map((v) => {
                    const row = getRow(v.id);
                    return (
                      <tr key={v.id} className="align-top">
                        <td className="px-3 py-2">
                          <div className="text-sm text-navy">{v.variantName || v.name}</div>
                          {v.sku && <div className="text-[11px] text-navy/70">SKU: {v.sku}</div>}
                        </td>
                        <td className="px-3 py-2">
                          {isBoxed ? (
                            <div className="flex items-center gap-1.5">
                              <input
                                type="number"
                                min={0}
                                value={row.boxes}
                                onChange={(e) =>
                                  setRowBoxesPieces(
                                    v.id,
                                    parseInt(e.target.value, 10) || 0,
                                    row.pieces,
                                  )
                                }
                                onFocus={(e) => e.target.select()}
                                className="w-14 rounded border border-surface-border px-1.5 py-1 text-center text-sm text-navy focus:outline-none focus:ring-1 focus:ring-brand-500"
                                title={`Number of whole ${w.pack.lowerOther}`}
                              />
                              <span className="text-xs text-navy/70">{w.pack.lowerOther}</span>
                              <span className="text-xs text-navy/30">+</span>
                              <input
                                type="number"
                                min={0}
                                max={unitsPerBox - 1}
                                value={row.pieces}
                                onChange={(e) =>
                                  setRowBoxesPieces(
                                    v.id,
                                    row.boxes,
                                    parseInt(e.target.value, 10) || 0,
                                  )
                                }
                                onFocus={(e) => e.target.select()}
                                className="w-14 rounded border border-surface-border px-1.5 py-1 text-center text-sm text-navy focus:outline-none focus:ring-1 focus:ring-brand-500"
                                title={`Extra ${w.base.lowerOther} (less than a full ${w.pack.lower})`}
                              />
                              <span className="text-xs text-navy/70">{w.base.short.other}</span>
                            </div>
                          ) : (
                            <input
                              type="number"
                              min={0}
                              value={row.qty}
                              onChange={(e) => setRowQty(v.id, parseInt(e.target.value, 10) || 0)}
                              onFocus={(e) => e.target.select()}
                              className="w-20 rounded border border-surface-border px-1.5 py-1 text-center text-sm text-navy focus:outline-none focus:ring-1 focus:ring-brand-500"
                            />
                          )}
                        </td>
                        {!isStandardParent && (
                          <td className="px-3 py-2">
                            {row.costEnabled ? (
                              <div className="flex items-center gap-1">
                                <span className="text-xs text-navy/70">$</span>
                                <input
                                  type="number"
                                  min={0}
                                  step={0.0001}
                                  value={row.cost}
                                  onChange={(e) => applyRow(v.id, { cost: e.target.value })}
                                  placeholder={
                                    parentUnitCost != null ? parentUnitCost.toFixed(4) : "0.0000"
                                  }
                                  className="w-24 rounded border border-surface-border px-1.5 py-1 text-sm text-navy focus:outline-none focus:ring-1 focus:ring-brand-500"
                                />
                                <button
                                  type="button"
                                  onClick={() => applyRow(v.id, { costEnabled: false, cost: "" })}
                                  className="text-navy/30 hover:text-navy"
                                  title="Use the generic's cost"
                                >
                                  <X className="h-3 w-3" />
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => applyRow(v.id, { costEnabled: true })}
                                className="text-xs text-brand-600 hover:underline"
                              >
                                Different cost?
                              </button>
                            )}
                          </td>
                        )}
                      </tr>
                    );
                  })
                )}

                {/* Inline new-variant rows — created via products.service.create()'s
                    inheritance server-side; everything but the name comes from
                    the parent. */}
                {newNames.map((n, i) => {
                  const row = getRow(n.id);
                  const error = newErrors[n.id];
                  const errorId = `${n.id}-error`;
                  const errorProps = (field: NewRowError["field"]) =>
                    error?.field === field
                      ? { "aria-invalid": true, "aria-describedby": errorId }
                      : {};
                  return (
                    <tr key={n.id} className="align-top bg-brand-50/30">
                      <td className="px-3 py-2">
                        <div className="flex items-center gap-1">
                          <input
                            id={`${n.id}-name`}
                            type="text"
                            // Only a row added by the button: the first one must not take focus on open.
                            autoFocus={n.id !== "new-1"}
                            value={n.name}
                            onChange={(e) => setNewName(n.id, e.target.value)}
                            maxLength={120}
                            placeholder="+ New variant name"
                            aria-label={`New variant name ${i + 1}`}
                            {...errorProps("name")}
                            className={cn(
                              "w-full rounded border px-2 py-1 text-sm text-navy focus:outline-none focus:ring-1 focus:ring-brand-500",
                              error?.field === "name" ? "border-danger" : "border-surface-border",
                            )}
                          />
                          {newNames.length > 1 && (
                            <button
                              type="button"
                              onClick={() => removeNewName(n.id)}
                              aria-label={`Remove new variant ${i + 1}`}
                              className="p-1.5 text-navy/30 hover:text-navy"
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                        {error && (
                          <p id={errorId} className="mt-1 text-xs text-danger">
                            {error.msg}
                          </p>
                        )}
                      </td>
                      <td className="px-3 py-2">
                        {isBoxed ? (
                          <div className="flex items-center gap-1.5">
                            <input
                              id={`${n.id}-qty`}
                              aria-label={`Boxes for new variant ${i + 1}`}
                              {...errorProps("qty")}
                              type="number"
                              min={0}
                              value={row.boxes}
                              onChange={(e) =>
                                setRowBoxesPieces(
                                  n.id,
                                  parseInt(e.target.value, 10) || 0,
                                  row.pieces,
                                )
                              }
                              onFocus={(e) => e.target.select()}
                              className="w-14 rounded border border-surface-border px-1.5 py-1 text-center text-sm text-navy focus:outline-none focus:ring-1 focus:ring-brand-500"
                              title={`Number of whole ${w.pack.lowerOther}`}
                            />
                            <span className="text-xs text-navy/70">{w.pack.lowerOther}</span>
                            <span className="text-xs text-navy/30">+</span>
                            <input
                              type="number"
                              min={0}
                              max={unitsPerBox - 1}
                              aria-label={`Pieces for new variant ${i + 1}`}
                              {...errorProps("qty")}
                              value={row.pieces}
                              onChange={(e) =>
                                setRowBoxesPieces(
                                  n.id,
                                  row.boxes,
                                  parseInt(e.target.value, 10) || 0,
                                )
                              }
                              onFocus={(e) => e.target.select()}
                              className="w-14 rounded border border-surface-border px-1.5 py-1 text-center text-sm text-navy focus:outline-none focus:ring-1 focus:ring-brand-500"
                              title={`Extra ${w.base.lowerOther} (less than a full ${w.pack.lower})`}
                            />
                            <span className="text-xs text-navy/70">{w.base.short.other}</span>
                          </div>
                        ) : (
                          <input
                            id={`${n.id}-qty`}
                            {...errorProps("qty")}
                            type="number"
                            min={0}
                            value={row.qty}
                            onChange={(e) => setRowQty(n.id, parseInt(e.target.value, 10) || 0)}
                            onFocus={(e) => e.target.select()}
                            aria-label={`Quantity for new variant ${i + 1}`}
                            className="w-20 rounded border border-surface-border px-1.5 py-1 text-center text-sm text-navy focus:outline-none focus:ring-1 focus:ring-brand-500"
                          />
                        )}
                      </td>
                      {!isStandardParent && (
                        <td className="px-3 py-2">
                          {row.costEnabled ? (
                            <div className="flex items-center gap-1">
                              <span className="text-xs text-navy/70">$</span>
                              <input
                                type="number"
                                min={0}
                                step={0.0001}
                                value={row.cost}
                                onChange={(e) => applyRow(n.id, { cost: e.target.value })}
                                placeholder={
                                  parentUnitCost != null ? parentUnitCost.toFixed(4) : "0.0000"
                                }
                                className="w-24 rounded border border-surface-border px-1.5 py-1 text-sm text-navy focus:outline-none focus:ring-1 focus:ring-brand-500"
                              />
                              <button
                                type="button"
                                onClick={() => applyRow(n.id, { costEnabled: false, cost: "" })}
                                className="text-navy/30 hover:text-navy"
                                title="Use the generic's cost"
                              >
                                <X className="h-3 w-3" />
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => applyRow(n.id, { costEnabled: true })}
                              className="text-xs text-brand-600 hover:underline"
                            >
                              Different cost?
                            </button>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })}
                {variants.filter((v) => rowQty(getRow(v.id)) > 0).length + newNames.length <
                  MAX_ASSIGNMENTS && (
                  <tr>
                    <td colSpan={3} className="px-3 py-2">
                      <button
                        type="button"
                        onClick={addNewName}
                        className="inline-flex items-center gap-1 text-xs text-brand-600 hover:underline"
                      >
                        <Plus className="h-3 w-3" />
                        Add another name
                      </button>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <p className="mt-3 text-xs text-navy/70">
            {isStandardParent
              ? `"${parent.name}" uses standard cost, so its cost is set by you and stays fixed. Variants keep their own standard cost during this transfer.`
              : "Leave a variant's cost blank to inherit the generic's average cost."}
          </p>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-surface-border px-6 py-4">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            onClick={() => void handleSubmit()}
            loading={assignToVariants.isPending}
            disabled={!canSubmit}
          >
            {assignedTotal > 0
              ? `Assign ${assignedTotal} ${w.baseShortFor(assignedTotal)}`
              : "Assign"}
          </Button>
        </div>
      </div>
    </div>
  );
}
