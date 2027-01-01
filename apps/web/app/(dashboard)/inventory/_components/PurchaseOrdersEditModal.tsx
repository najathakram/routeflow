"use client";

import * as React from "react";
import { X } from "lucide-react";
import { Button, useToast } from "@routeflow/ui/web";
import { costHidden, PO_ITEMS_NEED_COST_WORDS } from "@routeflow/types";
import { MODAL_BODY, MODAL_FOOTER, MODAL_FORM, MODAL_PANEL } from "./modal-panel";
import {
  usePurchaseOrder,
  useStockPositions,
  useUpdatePurchaseOrder,
  type UpdatePurchaseOrderInput,
} from "@/lib/api/inventory";
import {
  costlessLineIndexes,
  costlessLineMessage,
  linePack,
  poLineName,
  type PurchaseOrder,
  type Supplier,
} from "./purchase-orders-shared";
import {
  buildUpdateItems,
  explainEditError,
  isReceived,
  linesChanged,
  lineNotesOf,
  emptyEditLine,
  toEditLine,
  validateEditLines,
  type EditLine,
} from "./purchase-orders-edit";
import { CostEye } from "@/components/cost/CostDisplay";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { useRecordLeaveGuard } from "@/components/record-kit/record-leave-guard";
import { useRevealOnOpen } from "../../products/[id]/units-v2/units/usePanelDisclosure";
import { PurchaseOrderLinesTable, type CatalogProduct } from "./PurchaseOrderLinesTable";
import { PurchaseOrderReadOnlyLines } from "./PurchaseOrderReadOnlyLines";
import { PurchaseOrderScanBar } from "./PurchaseOrderScanBar";
import { usePurchaseOrderScan } from "./use-po-scan";

/**
 * Escape, for this hand-rolled overlay (it is a bare `fixed inset-0` div, not the Radix Modal, so it
 * gets no Escape handling for free — W2 saw the key do nothing). The handler decides what Escape
 * means right now (Back on the prompt, close on the form, nothing while a save is in flight).
 */
function useEscape(handler: () => void) {
  const ref = React.useRef(handler);
  ref.current = handler;
  React.useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      ref.current();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);
}

/**
 * The one frame both shells share: the overlay panel (list row, fallback) or, with `inline`, a section in the
 * page (W-1484: the PO page edits its lines in place). The body inside is the same component either way.
 */
function EditShell({
  inline,
  width,
  children,
}: {
  inline?: boolean;
  width: string;
  children: React.ReactNode;
}) {
  if (inline) {
    return (
      <section
        data-testid="po-inline-edit"
        className="rounded-xl border border-surface-border bg-white"
      >
        {children}
      </section>
    );
  }
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div className={`${MODAL_PANEL} ${width}`}>{children}</div>
    </div>
  );
}

const inputCls =
  "w-full rounded border border-surface-border px-2 py-1.5 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500";

/**
 * Edit a purchase order (LANE-U step 6, web half). DRAFT/SENT orders edit freely. A
 * PARTIAL/RECEIVED order's lines are protected: a received line can't drop below what
 * arrived, change product or be removed (a return is the only way out), extra quantity
 * or a new line is outstanding and arrives later through the normal receive — and
 * saving a change to the lines asks "Re-apply to inventory?" because the API needs an
 * explicit answer: [Re-apply] restates the cost of what was received in stock and
 * average cost, [Keep stock as is] changes the document only.
 */
function EditModalBody({
  po,
  suppliers,
  products,
  onClose,
  inline,
}: {
  po: PurchaseOrder;
  suppliers: Supplier[];
  products: CatalogProduct[];
  onClose: () => void;
  inline?: boolean;
}) {
  const updatePO = useUpdatePurchaseOrder({ localErrorToast: true });
  const { toast } = useToast();
  const received = isReceived(po);
  // Without cost rights the items are read-only and never sent: a save carries the header fields only.
  const hidden = costHidden(po);

  // The page list alone builds the first lines; a product a scan brings in joins it below.
  const listPack = (productId: string) =>
    Number(products.find((p) => p.id === productId)?.unitsPerBox ?? 0);

  const originalDate = po.expectedDate ? po.expectedDate.slice(0, 10) : "";
  const [supplierId, setSupplierId] = React.useState(po.supplier?.id ?? "");
  const [expectedDate, setExpectedDate] = React.useState(originalDate);
  const [notes, setNotes] = React.useState(po.notes ?? "");
  const [lines, setLines] = React.useState<EditLine[]>(() =>
    po.items.map((i) => toEditLine(i, listPack(i.productId))),
  );
  // B1526: the same scan bar and add rules as Create (one hook), so a resumed draft can be scanned into.
  const scan = usePurchaseOrderScan<EditLine>({
    products,
    lines,
    setLines,
    makeLine: emptyEditLine,
  });
  const productById = scan.productById;
  const unitsPerBoxFor = (productId: string) =>
    Number(productById.get(productId)?.unitsPerBox ?? 0);
  // W-1478: this order's own incoming is left out of the stock figures it is being edited against.
  const stock = useStockPositions(
    lines.map((l) => l.productId),
    { excludePoId: po.id },
  );
  const [error, setError] = React.useState<string | null>(null);
  /** The pending payload while the operator answers "Re-apply to inventory?". */
  const [pending, setPending] = React.useState<UpdatePurchaseOrderInput | null>(null);

  const supplierChanged = supplierId !== (po.supplier?.id ?? "");

  // Unsaved edits: Escape, X and Cancel ask first (same copy as the record kit's leave guard), never throw input away.
  // The record kit's guard owns `dirty` (and asks before a link, Back or a tab close takes the person away).
  const leave = useRecordLeaveGuard({
    what: "purchase order",
    value: { supplierId, expectedDate, notes, lines },
    ready: true,
  });
  const dirty = leave.dirty;
  // A failed save puts its error at the bottom of a tall form: bring it into view (the 390 overlay scrolls).
  const errorRef = React.useRef<HTMLParagraphElement>(null);
  useRevealOnOpen(errorRef, !!error);
  const [confirmDiscard, setConfirmDiscard] = React.useState(false);
  // The one way out of the form (Escape, X, Cancel). Ignored while a save is in flight, so a half-sent PATCH is
  // never abandoned mid-air and Discard can never close the editor while the save still lands.
  const requestClose = () => {
    if (updatePO.isPending) return;
    if (dirty) setConfirmDiscard(true);
    else onClose();
  };
  // A live (not void) supplier bill locks the lines and the supplier on the server.
  const billed = !!po.vendorBill && po.vendorBill.status !== "VOID";

  // Escape = the same as the visible way out: Back on the Re-apply prompt, Cancel on the form.
  useEscape(() => {
    if (updatePO.isPending || confirmDiscard) return;
    if (pending) {
      setPending(null);
      setError(null);
    } else {
      requestClose();
    }
  });

  /** A line's product may be missing from the catalog list (archived) — keep it selectable. */
  const nameFor = (line: EditLine) =>
    productById.get(line.productId)?.name ??
    poLineName({ product: po.items.find((i) => i.id === line.id)?.product });

  const send = (payload: UpdatePurchaseOrderInput) => {
    setError(null);
    updatePO.mutate(
      { id: po.id, ...payload },
      {
        onSuccess: () => {
          toast({ title: "Purchase order updated.", variant: "success" });
          onClose();
        },
        onError: (err) => {
          const message = explainEditError(err) ?? "Failed to update purchase order.";
          setError(message); // the one error: inline, in the editor (no toast, the global one is silenced too)
        },
      },
    );
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (hidden) {
      const headerOnly: UpdatePurchaseOrderInput = {
        ...(supplierChanged ? { supplierId } : {}),
        ...(expectedDate !== originalDate ? { expectedDate: expectedDate || null } : {}),
        ...(notes !== (po.notes ?? "") ? { notes: notes || null } : {}),
      };
      if (Object.keys(headerOnly).length === 0) onClose();
      else send(headerOnly);
      return;
    }
    const items = buildUpdateItems(lines, unitsPerBoxFor);
    const changed = linesChanged(po, items);
    const lineNotes = lineNotesOf(po, lines);
    // W-1484: a save that only adds notes leaves the lines alone, so their rules (and a legacy costless line) don't block it.
    if (!(lineNotes.length > 0 && !changed && !(received && supplierChanged))) {
      const problem = validateEditLines(lines, unitsPerBoxFor);
      if (problem) {
        setError(problem);
        return;
      }
      // B1526: the same costless-line refusal and words as Create (one shared rule).
      const costless = costlessLineIndexes(lines, (l) => linePack(l, unitsPerBoxFor(l.productId)));
      if (costless.length > 0) {
        const message = costlessLineMessage(costless[0]);
        setError(message);
        toast({ title: "Validation", description: message, variant: "warning" });
        return;
      }
    }

    const payload: UpdatePurchaseOrderInput = {
      ...(supplierChanged ? { supplierId } : {}),
      ...(expectedDate !== originalDate ? { expectedDate: expectedDate || null } : {}),
      ...(notes !== (po.notes ?? "") ? { notes: notes || null } : {}),
      // `items` is what makes the server run the reverse/re-post leg at all — a supplier
      // change on a received order sends the (unchanged) lines so its receipts are re-posted
      // under the new supplier; without them only the PO header would move.
      ...(changed || (received && supplierChanged) ? { items } : {}),
      ...(lineNotes.length > 0 ? { lineNotes } : {}),
    };
    if (Object.keys(payload).length === 0) {
      onClose();
      return;
    }
    if (received && (changed || supplierChanged)) {
      setPending(payload); // ask what should happen to stock
      return;
    }
    send(payload);
  };

  return (
    <EditShell inline={inline} width="max-w-2xl">
      <>
        <div className="flex items-center justify-between border-b border-surface-border px-6 py-4">
          <h2 className="text-base font-semibold text-navy">Edit {po.poNumber}</h2>
          {/* Over the list the page's own eye is covered; on the order page it is in reach */}
          {!inline && !hidden && <CostEye className="ml-auto mr-2" />}
          <button
            type="button"
            onClick={requestClose}
            aria-label="Close"
            className="rounded p-1 text-navy/70 hover:bg-surface-raised hover:text-navy"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {pending ? (
          <div className="space-y-4 px-6 py-5" role="dialog" aria-label="Re-apply to inventory?">
            <h3 className="text-sm font-semibold text-navy">Re-apply to inventory?</h3>
            <p className="text-sm text-navy/80">
              {po.poNumber} has already been received. <strong>Re-apply</strong> restates the cost
              (and supplier) of what was received in your stock and average cost.{" "}
              <strong>Keep stock as is</strong> changes the purchase order only — stock and cost
              stay exactly as they are.
            </p>
            <p className="text-xs text-navy/60">
              Either way, the quantity that was received doesn&apos;t change. Extra quantity or a
              new line stays outstanding until you receive it.
            </p>
            {supplierChanged && (
              <p className="text-xs text-amber-700">
                A supplier change can only be saved together with re-applying inventory.
              </p>
            )}
            {error && (
              <p role="alert" className="rounded bg-red-50 px-3 py-2 text-xs text-red-700">
                {error}
              </p>
            )}
            <div className="flex flex-wrap justify-end gap-2 pt-1">
              <Button
                variant="secondary"
                type="button"
                onClick={() => {
                  setPending(null);
                  setError(null);
                }}
              >
                Back
              </Button>
              <Button
                variant="secondary"
                type="button"
                disabled={supplierChanged || updatePO.isPending}
                onClick={() => send({ ...pending, reapplyInventory: false })}
              >
                Keep stock as is
              </Button>
              <Button
                type="button"
                loading={updatePO.isPending}
                onClick={() => send({ ...pending, reapplyInventory: true })}
              >
                Re-apply
              </Button>
            </div>
          </div>
        ) : (
          <form
            onSubmit={handleSubmit}
            // The browser's own min/step checks would swallow our messages (e.g. why a received
            // quantity can't drop) — validateEditLines explains it instead.
            noValidate
            onKeyDown={(e) => {
              // Enter in a field (a scan, a quantity, a cost) never saves the order: only the button does.
              if (e.key === "Enter" && e.target instanceof HTMLInputElement) e.preventDefault();
            }}
            className={MODAL_FORM}
          >
            <div className={MODAL_BODY}>
              {received && (
                <p className="rounded bg-surface-raised px-3 py-2 text-xs text-navy/80">
                  Already received: a received line can&apos;t go below what arrived, change product
                  or be removed.
                  {!billed && " Extra quantity and new lines stay outstanding."}
                  {hidden && " The supplier can't be changed without cost permission."}
                </p>
              )}
              {billed && (
                <p className="rounded bg-surface-raised px-3 py-2 text-xs text-navy/80">
                  This PO has a bill, so its lines, line notes and supplier are locked.
                </p>
              )}
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label htmlFor="po-edit-supplier" className="mb-1 block text-xs text-navy">
                    Supplier
                  </label>
                  <select
                    id="po-edit-supplier"
                    value={supplierId}
                    onChange={(e) => setSupplierId(e.target.value)}
                    disabled={billed || (hidden && received)}
                    className={`${inputCls} disabled:cursor-not-allowed disabled:bg-surface-raised disabled:text-navy/70`}
                  >
                    {!suppliers.some((s) => s.id === supplierId) && (
                      <option value={supplierId}>{po.supplier?.name ?? "—"}</option>
                    )}
                    {suppliers
                      .filter((s) => s.isActive || s.id === supplierId)
                      .map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="po-edit-date" className="mb-1 block text-xs text-navy">
                    Expected date
                  </label>
                  <input
                    id="po-edit-date"
                    type="date"
                    value={expectedDate}
                    onChange={(e) => setExpectedDate(e.target.value)}
                    className={inputCls}
                  />
                </div>
              </div>

              {hidden && (
                <>
                  <p className="rounded bg-surface-raised px-3 py-2 text-xs text-navy/80">
                    {PO_ITEMS_NEED_COST_WORDS}
                  </p>
                  <PurchaseOrderReadOnlyLines
                    items={po.items ?? []}
                    catalogById={new Map(products.map((p) => [p.id, p]))}
                    status={po.status}
                    costHidden
                  />
                </>
              )}
              {!hidden && !billed && <PurchaseOrderScanBar {...scan.barProps} />}
              {!hidden && (
                <PurchaseOrderLinesTable
                  lines={lines}
                  setLines={setLines}
                  products={scan.allProducts}
                  received={received}
                  frozen={billed}
                  fallbackName={nameFor}
                  stock={{
                    byId: stock.data ?? new Map(),
                    loading: stock.isLoading,
                    error: stock.isError,
                    onRetry: () => void stock.refetch(),
                    reservedComplete: stock.reservedComplete,
                  }}
                />
              )}

              <div>
                <label htmlFor="po-edit-notes" className="mb-1 block text-xs text-navy">
                  Notes
                </label>
                <textarea
                  id="po-edit-notes"
                  rows={2}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  aria-describedby="po-edit-notes-hint"
                  className="w-full resize-none rounded border border-surface-border px-3 py-2 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
                />
                <p id="po-edit-notes-hint" className="mt-0.5 text-[10px] text-navy/50">
                  Printed on the PO sent to the supplier.
                </p>
              </div>

              {error && (
                <p
                  ref={errorRef}
                  role="alert"
                  className="rounded bg-red-50 px-3 py-2 text-xs text-red-700"
                >
                  {error}
                </p>
              )}
            </div>
            <div className={MODAL_FOOTER}>
              <Button variant="secondary" onClick={requestClose} type="button">
                Cancel
              </Button>
              <Button type="submit" loading={updatePO.isPending}>
                Save changes
              </Button>
            </div>
          </form>
        )}
      </>
      {leave.dialog}
      <ConfirmDialog
        open={confirmDiscard}
        onClose={() => setConfirmDiscard(false)}
        onConfirm={() => {
          setConfirmDiscard(false);
          onClose();
        }}
        title="Discard your changes?"
        description="You have unsaved edits to this purchase order. If you close now they are lost."
        confirmLabel="Discard"
        cancelLabel="Keep editing"
        variant="danger"
      />
    </EditShell>
  );
}

/**
 * The exported modal loads what the form must be built from BEFORE it mounts:
 *  - the FRESH purchase order (the list row can be stale, and `items` is a full
 *    replacement — a line added since the list loaded would otherwise be deleted, and a
 *    line received since would have a stale floor), and
 *  - the product catalog (a boxed line's Boxes + Pieces / cost-per-box shape depends on
 *    `unitsPerBox`; building the form before it arrives would show per-piece figures that
 *    flip to per-box once it does).
 * The form is then built once from a frozen snapshot, so a background refetch can't
 * reshuffle it mid-edit.
 */
export function PurchaseOrdersEditModal({
  po,
  suppliers,
  products,
  onClose,
  inline,
}: {
  po: PurchaseOrder;
  suppliers: Supplier[];
  products: CatalogProduct[];
  onClose: () => void;
  /** Render in the page as a section instead of the overlay (the PO page's in-place edit). */
  inline?: boolean;
}) {
  const { data: fresh, isError } = usePurchaseOrder(po.id);
  const snapshot = React.useRef<PurchaseOrder | null>(null);
  if (!snapshot.current && fresh && products.length > 0) snapshot.current = fresh as PurchaseOrder;
  // While loading (no body yet) Escape closes; once the body mounts it owns the key.
  useEscape(() => {
    if (!snapshot.current) onClose();
  });

  if (snapshot.current) {
    return (
      <EditModalBody
        po={snapshot.current}
        suppliers={suppliers}
        products={products}
        onClose={onClose}
        inline={inline}
      />
    );
  }
  return (
    <EditShell inline={inline} width="max-w-md">
      <>
        <div className="flex items-center justify-between border-b border-surface-border px-6 py-4">
          <h2 className="text-base font-semibold text-navy">Edit {po.poNumber}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="rounded p-1 text-navy/70 hover:bg-surface-raised hover:text-navy"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <p role="status" className="px-6 py-8 text-center text-sm text-navy/70">
          {isError ? "Couldn't load this purchase order — close and try again." : "Loading…"}
        </p>
      </>
    </EditShell>
  );
}
