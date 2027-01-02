"use client";

import * as React from "react";
import { Plus, X } from "lucide-react";
import { Button, Modal, ScrollShadow, useToast } from "@routeflow/ui/web";
import { formatMoney } from "@/lib/format";
import { Cost, CostEye, CostField, OwnCosts } from "@/components/cost/CostDisplay";
import { SavedTryNotice } from "@/components/SavedTryNotice";
import {
  changedTry,
  FIRST_TRY_SAVED,
  isSpentKey,
  type SavedTry,
  useNoticeWait,
} from "@/lib/create-key";
import { outcomeUnknown } from "@/lib/credit-note-error-copy";
import { useCreatePurchaseOrder, useStockPositions } from "@/lib/api/inventory";
import { POLineStock } from "./POLineStock";
import { PurchaseOrderScanBar } from "./PurchaseOrderScanBar";
import { usePurchaseOrderScan } from "./use-po-scan";
import type { POProductRow } from "./po-scan-lines";
import {
  costlessLineIndexes,
  costlessLineMessage,
  emptyPOLine,
  resolvePOLine,
  resolvePOLineAmounts,
  toCreateItem,
  type POLineItem,
  type Supplier,
} from "./purchase-orders-shared";
import { derivedCaseCost, unitWords } from "@routeflow/pricing";

// U-3a: a PO line carries no per-product label yet, so this prints the default words.
const UW = unitWords();

/** A line field's form name ("boxes-0"): names the control for autofill and tests. */
const fieldName = (key: string, i: number) => `${key}-${i}`;

export function CreatePOModal(props: React.ComponentProps<typeof CreatePOWindow>) {
  return (
    <OwnCosts>
      <CreatePOWindow {...props} />
    </OwnCosts>
  );
}

function CreatePOWindow({
  suppliers,
  products,
  onClose,
  defaultSupplierId,
  initialLines,
}: {
  suppliers: Supplier[];
  products: POProductRow[];
  onClose: () => void;
  defaultSupplierId?: string;
  /** W-2473: a starting set of lines (built with `emptyPOLine`); empty cost still fills from average cost. */
  initialLines?: POLineItem[];
}) {
  const createPO = useCreatePurchaseOrder();
  const [firstTry, setFirstTry] = React.useState<SavedTry | null>(null);
  const { waiting, waitFor, pressed } = useNoticeWait(true);
  const { toast } = useToast();
  const [supplierId, setSupplierId] = React.useState(defaultSupplierId ?? "");
  const [supplierError, setSupplierError] = React.useState(false);
  const [expectedDate, setExpectedDate] = React.useState("");
  const [notes, setNotes] = React.useState("");
  const [lines, setLines] = React.useState<POLineItem[]>(() =>
    initialLines?.length ? initialLines : [emptyPOLine()],
  );

  /** Line numbers (0-based) submitted with a quantity but no cost. */
  const [missingCost, setMissingCost] = React.useState<number[]>([]);
  // B1526: the scan side (catalog read, options, add rule) is shared with Edit purchase order.
  const scan = usePurchaseOrderScan<POLineItem>({
    products,
    lines,
    setLines,
    makeLine: emptyPOLine,
  });
  const { options, productById } = scan;
  const unitsPerBoxFor = (productId: string) =>
    Number(productById.get(productId)?.unitsPerBox ?? 0);
  // W-1478: one debounced read for every line's stock; a failed read never blocks Create.
  const stock = useStockPositions(lines.map((l) => l.productId));

  const addLine = () => setLines((l) => [...l, emptyPOLine()]);
  const removeLine = (i: number) => setLines((l) => l.filter((_, idx) => idx !== i));
  // W-2080: a row's cost is "filled" from the product's stored average, or "typed" (a typed or cleared cost is final).
  // A filled cost goes with its product: switching the product clears it, and the effect fills the new one.
  const costSource = React.useRef(new Map<string, "filled" | "typed">());
  const updateLine = (i: number, field: keyof POLineItem, val: string) => {
    const uid = lines[i]?.uid ?? "";
    const resetFilled =
      field === "productId" &&
      costSource.current.get(uid) === "filled" &&
      val !== lines[i]?.productId;
    if (field === "unitCost") costSource.current.set(uid, "typed");
    if (resetFilled) costSource.current.delete(uid);
    setLines((l) =>
      l.map((line, idx) =>
        idx === i ? { ...line, [field]: val, ...(resetFilled ? { unitCost: "" } : {}) } : line,
      ),
    );
  };
  React.useEffect(() => {
    if (!stock.data?.size) return;
    setLines((cur) => {
      let changed = false;
      const next = cur.map((line) => {
        const uid = line.uid ?? "";
        const avg = stock.data?.get(line.productId)?.averageCost;
        if (line.unitCost !== "" || costSource.current.has(uid) || !avg || avg <= 0) return line;
        costSource.current.set(uid, "filled");
        changed = true;
        const upb = Number(productById.get(line.productId)?.unitsPerBox ?? 0);
        return { ...line, unitCost: String(derivedCaseCost(avg, upb)) };
      });
      return changed ? next : cur;
    });
  }, [stock.data, productById, lines]);

  const total = lines.reduce(
    (sum, l) => sum + resolvePOLineAmounts(l, unitsPerBoxFor(l.productId)).totalCost,
    0,
  );

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    // W-2080: the API refuses an order with no supplier, so say so on the field and send nothing.
    if (!supplierId) {
      setSupplierError(true);
      return;
    }
    const costless = costlessLineIndexes(lines, (l) => unitsPerBoxFor(l.productId));
    setMissingCost(costless);
    if (costless.length > 0) {
      toast({
        title: "Validation",
        description: costlessLineMessage(costless[0]),
        variant: "warning",
      });
      return;
    }
    const items = lines
      .filter((l) => {
        if (!l.productId || !l.unitCost) return false;
        const upb = unitsPerBoxFor(l.productId);
        return upb > 1 ? Number(l.boxes) > 0 || Number(l.pieces) > 0 : !!l.qty;
      })
      .map((l) => toCreateItem(l, unitsPerBoxFor(l.productId)));

    if (items.length === 0) {
      toast({
        title: "Validation",
        description: "Add at least one line item.",
        variant: "warning",
      });
      return;
    }

    setFirstTry(null);
    pressed.current = document.activeElement as HTMLElement;
    createPO.mutate(
      {
        supplierId,
        expectedDate: expectedDate || undefined,
        items,
        notes: notes || undefined,
      },
      {
        onSuccess: (po) => {
          toast({
            title: po.replayed ? "Purchase order was already saved" : "Purchase order created.",
            description: po.replayed ? FIRST_TRY_SAVED : undefined,
            variant: "success",
          });
          onClose();
        },
        onError: (err) => {
          if (outcomeUnknown(err)) return; // the hook says it, also when this window is gone
          if (!isSpentKey(err))
            return toast({ title: "Failed to create purchase order.", variant: "error" });
          // no amount: it is a cost, and the cost eye may hide costs
          void waitFor(
            changedTry(err, 0, (id) => ({
              href: `/purchase-orders/${id}`,
              text: "Open the saved purchase order",
            })),
          ).then(setFirstTry);
        },
      },
    );
  };

  return (
    // W-2088: the shared Radix dialog (role=dialog, focus trap, Escape, header X), not a hand-rolled overlay.
    <Modal
      open
      onClose={onClose}
      title="Create purchase order"
      className="max-w-2xl"
      // A stray click (the backdrop, a toast) never discards a half-filled order.
      onInteractOutside={(e) => e.preventDefault()}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} type="button">
            Cancel
          </Button>
          <Button type="submit" form="po-create-form" loading={createPO.isPending || waiting}>
            Create PO
          </Button>
        </>
      }
    >
      <form
        id="po-create-form"
        onSubmit={handleSubmit}
        onKeyDown={(e) => {
          // Enter in a field (a scan, a quantity, a cost) never creates the order: only the button does.
          if (e.key === "Enter" && e.target instanceof HTMLInputElement) e.preventDefault();
        }}
      >
        <div className="space-y-4">
          {firstTry && <SavedTryNotice saved={firstTry} />}
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label htmlFor="po-supplier" className="mb-1 block text-xs text-navy">
                Supplier <span aria-hidden="true">*</span>
              </label>
              <select
                id="po-supplier"
                aria-required="true"
                aria-invalid={supplierError || undefined}
                value={supplierId}
                onChange={(e) => {
                  setSupplierId(e.target.value);
                  setSupplierError(false);
                }}
                className="w-full rounded border border-surface-border px-3 py-2 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
              >
                <option value="">Choose a supplier…</option>
                {suppliers
                  .filter((s) => s.isActive)
                  .map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
              </select>
              {supplierError && (
                <p role="alert" className="mt-0.5 text-[11px] text-red-600">
                  Choose a supplier
                </p>
              )}
            </div>
            <div>
              <label className="mb-1 block text-xs text-navy">Expected date</label>
              <input
                type="date"
                value={expectedDate}
                onChange={(e) => setExpectedDate(e.target.value)}
                className="w-full rounded border border-surface-border px-3 py-2 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
              />
            </div>
          </div>

          {/* Line items */}
          <div>
            <PurchaseOrderScanBar {...scan.barProps} inWindow />
            <div className="mb-2 flex items-center justify-between">
              <label className="text-sm font-semibold text-navy">Line items</label>
              <CostEye className="ml-auto" />
              <button
                type="button"
                onClick={addLine}
                className="flex items-center gap-1 rounded px-2 py-1 text-xs text-brand-600 hover:bg-brand-50"
              >
                <Plus className="h-3 w-3" /> Add Row
              </button>
            </div>

            <p className="text-xs text-navy/70 md:hidden">
              Swipe the table sideways to see cost and totals.
            </p>
            <ScrollShadow
              className="rounded-lg border border-surface-border"
              scrollLabel="Order lines"
              scrollerProps={
                { "data-testid": "po-lines-scroll" } as React.HTMLAttributes<HTMLDivElement>
              }
            >
              <table className="min-w-[640px] w-full text-sm">
                <thead className="bg-surface-raised text-xs text-navy/70">
                  <tr>
                    <th className="px-3 py-2 text-left font-medium">Product</th>
                    <th className="px-3 py-2 text-left font-medium w-40">Qty</th>
                    <th className="px-3 py-2 text-left font-medium w-28">
                      Cost per {UW.pack.lower} / {UW.base.lower}
                    </th>
                    <th className="px-3 py-2 text-right font-medium w-24">Subtotal</th>
                    <th className="w-8" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-surface-border">
                  {lines.map((line, i) => {
                    const upb = unitsPerBoxFor(line.productId);
                    const isBoxed = upb > 1;
                    const { qty } = resolvePOLine(line, upb);
                    const subtotal = resolvePOLineAmounts(line, upb).totalCost;
                    return (
                      <tr key={i}>
                        <td className="px-3 py-2">
                          <select
                            name={`product-${i}`}
                            aria-label={`Product, line ${i + 1}`}
                            value={line.productId}
                            onChange={(e) => updateLine(i, "productId", e.target.value)}
                            className="w-full rounded border border-surface-border px-2 py-1.5 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
                          >
                            <option value="">Select…</option>
                            {options.map((o) => (
                              <option key={o.id} value={o.id}>
                                {o.label}
                              </option>
                            ))}
                          </select>
                          {line.productId && (
                            <POLineStock
                              item={stock.data?.get(line.productId)}
                              livePack={unitsPerBoxFor(line.productId)}
                              loading={stock.isLoading}
                              error={stock.isError}
                              onRetry={() => void stock.refetch()}
                              reservedComplete={stock.reservedComplete}
                              thisCost={resolvePOLine(line, upb).unitCost}
                            />
                          )}
                        </td>
                        <td className="px-3 py-2">
                          {isBoxed ? (
                            <div className="flex items-center gap-1">
                              <input
                                type="number"
                                min={0}
                                step={1}
                                placeholder="0"
                                title={UW.pack.other}
                                name={fieldName("boxes", i)}
                                aria-label={`${UW.pack.other}, line ${i + 1}`}
                                value={line.boxes}
                                onChange={(e) => updateLine(i, "boxes", e.target.value)}
                                className="w-full min-w-[3.5rem] rounded border border-surface-border px-1.5 py-1.5 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
                              />
                              <span className="text-navy/30">+</span>
                              <input
                                type="number"
                                min={0}
                                max={upb - 1}
                                step={1}
                                placeholder="0"
                                title={`Extra ${UW.base.lowerOther}`}
                                name={fieldName("pieces", i)}
                                aria-label={`Extra ${UW.base.lowerOther}, line ${i + 1}`}
                                value={line.pieces}
                                onChange={(e) => updateLine(i, "pieces", e.target.value)}
                                className="w-full min-w-[3.5rem] rounded border border-surface-border px-1.5 py-1.5 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
                              />
                            </div>
                          ) : (
                            <input
                              type="number"
                              min={0.001}
                              step={0.001}
                              placeholder="0"
                              name={`qty-${i}`}
                              aria-label={`Quantity, line ${i + 1}`}
                              value={line.qty}
                              onChange={(e) => updateLine(i, "qty", e.target.value)}
                              className="w-full rounded border border-surface-border px-2 py-1.5 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
                            />
                          )}
                          {isBoxed && (
                            <p className="mt-0.5 text-[10px] text-navy/50">
                              {UW.pack.lowerOther} + {UW.base.short.other} · {qty}{" "}
                              {UW.baseShortFor(qty)} total
                            </p>
                          )}
                        </td>
                        <td className="px-3 py-2">
                          <CostField value={line.unitCost} label={`Cost, line ${i + 1}`}>
                            <input
                              type="number"
                              min={0}
                              step={0.0001}
                              placeholder="0.00"
                              title={`Cost per ${isBoxed ? UW.pack.lower : UW.base.lower}`}
                              aria-label={`Cost per ${isBoxed ? UW.pack.lower : UW.base.lower}`}
                              name={`cost-${i}`}
                              value={line.unitCost}
                              onChange={(e) => updateLine(i, "unitCost", e.target.value)}
                              className="w-full rounded border border-surface-border px-2 py-1.5 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
                            />
                          </CostField>
                          <p className="mt-0.5 text-[10px] text-navy/50">
                            per {isBoxed ? UW.pack.lower : UW.base.lower}
                          </p>
                          {missingCost.includes(i) && !line.unitCost && (
                            <p role="alert" className="mt-0.5 text-[11px] text-red-600">
                              Add a cost for line {i + 1}
                            </p>
                          )}
                        </td>
                        <td className="px-3 py-2 text-right text-navy/70">
                          {subtotal > 0 ? <Cost>{formatMoney(subtotal)}</Cost> : "—"}
                        </td>
                        <td className="px-2 py-2">
                          <button
                            type="button"
                            aria-label={`Remove line ${i + 1}`}
                            onClick={() => removeLine(i)}
                            disabled={lines.length === 1}
                            className="rounded p-1 text-navy/30 hover:bg-red-50 hover:text-red-500 disabled:opacity-30"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot className="border-t border-surface-border bg-surface-raised/50">
                  <tr>
                    <td
                      colSpan={3}
                      className="px-3 py-2 text-right text-xs font-medium text-navy/70"
                    >
                      Total
                    </td>
                    <td className="px-3 py-2 text-right text-sm font-semibold text-navy">
                      <Cost>{formatMoney(total)}</Cost>
                    </td>
                    <td />
                  </tr>
                </tfoot>
              </table>
            </ScrollShadow>
          </div>

          <div>
            <label className="mb-1 block text-xs text-navy">Notes</label>
            <textarea
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              className="w-full resize-none rounded border border-surface-border px-3 py-2 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
            />
          </div>
        </div>
      </form>
    </Modal>
  );
}
