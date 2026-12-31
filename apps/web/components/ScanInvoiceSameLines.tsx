// W-3070: the amber "you may have this bill already" warning of the bill scan, kept out of the modal.
import { AlertCircle, ExternalLink } from "lucide-react";
import type { SameLinesBill } from "@routeflow/types";
import type { ScannedItem } from "@/lib/api/invoice-scan";
import { fmt, fmtCalendarDate } from "@/lib/formatting";
import { useCostDisplay } from "./cost/CostDisplay";
import type { PieceSnapshot } from "@/lib/scan-line-units";
import type { InvoiceGroup, ReviewItem } from "./ScanInvoiceModal";

/**
 * A row's pieces-terms canonical truth, derived from its current on-screen
 * qty/unitCost/packSize (unit is DERIVED from `packSize > 1`, never stored
 * separately). Recomputed after every DIRECT qty/unitCost/packSize edit so
 * the Boxes/Pieces toggle always replays what's actually on screen — never a
 * stale OCR extraction. The toggle itself must NOT call this: it replays the
 * row's existing `preConvert` snapshot instead, so repeated toggling never
 * drifts (see `toBillLine` in lib/scan-line-units.ts).
 */
export function canonicalizeLine(
  qty: string,
  unitCost: string,
  packSize: number | null,
): PieceSnapshot {
  const q = parseFloat(qty) || 0;
  const c = parseFloat(unitCost) || 0;
  const pack = packSize && packSize > 1 ? packSize : null;
  return pack ? { qtyPieces: q * pack, costPerPiece: c / pack } : { qtyPieces: q, costPerPiece: c };
}

/**
 * W-3070: true while the rows still carry the scanned money. Qty and price as typed, or the unit toggle's piece
 * snapshot, may match: switching Boxes/Pieces or saying what a line is does not change the bill.
 */
function linesAsScanned(rows: ReviewItem[], scanned: ScannedItem[]): boolean {
  const same = (a: number, b: number) => a.toFixed(4) === b.toFixed(4);
  // An added line nobody has filled in changes nothing.
  const filled = rows.filter(
    (r) => r.productId || r.description.trim() || r.extractedName || parseFloat(r.unitCost),
  );
  return (
    filled.length === scanned.length &&
    filled.every((row, i) => {
      const item = scanned[i];
      const qty = String(item.qty ?? 1);
      const cost = String(item.unitCost ?? 0);
      const rowQty = row.splits?.length
        ? row.splits.reduce((s, x) => s + (parseFloat(x.qty) || 0), 0)
        : parseFloat(row.qty) || 0;
      if (same(rowQty, parseFloat(qty)) && same(parseFloat(row.unitCost) || 0, parseFloat(cost)))
        return true;
      // The snapshot may count the paper's quantity as pieces or as cases of the dialled-in size.
      const snap = row.splits?.length ? undefined : row.preConvert;
      return (
        !!snap &&
        [item.packSize, row.ppbDraft].some((pack) => {
          const was = canonicalizeLine(qty, cost, pack ?? null);
          return same(snap.qtyPieces, was.qtyPieces) && same(snap.costPerPiece, was.costPerPiece);
        })
      );
    })
  );
}

/** The earlier bill with these items and total, unless a stronger warning already shows. */
export function sameLinesBillOf(inv: InvoiceGroup): SameLinesBill | null {
  const scan = inv.scanResult;
  if (!scan || !inv.supplierId || inv.createMode === "expense" || inv.duplicate) return null;
  // W-3004: once a save of this invoice has reached the server, its own message wins.
  if (inv.savedTry || inv.afterSaved || inv.createdBillId) return null;
  if (scan.priorScan?.status === "POSTED" && scan.priorScan.vendorBillId) return null;
  const bill = scan.sameLinesBills?.find((b) => b.supplierId === inv.supplierId);
  return bill && linesAsScanned(inv.reviewItems, scan.items ?? []) ? bill : null;
}

/** The batch message's words for what was left out: only a sure match is called recorded. */
export function skippedNote(invoices: InvoiceGroup[]): string {
  const skipped = invoices.filter((x) => x.status === "skipped");
  const unsure = skipped.filter((x) => x.skippedUnsure).length;
  const recorded = skipped.length - unsure;
  return [
    recorded > 0 ? `${recorded} skipped as already recorded` : "",
    unsure > 0 ? `${unsure} skipped` : "",
  ]
    .filter(Boolean)
    .join(", ");
}

export const dotLabel = (inv: InvoiceGroup, label: string) =>
  inv.status === "skipped" && inv.skippedUnsure ? "Skipped" : label;

/** The buttons both bill warnings offer: open the bill, or leave this invoice out. */
export function BillActions({
  billId,
  disabled,
  onSkip,
  children,
}: {
  billId: string;
  disabled?: boolean;
  onSkip: () => void;
  children?: React.ReactNode;
}) {
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <a
        href={`/vendor-bills/${billId}`}
        target="_blank"
        rel="noopener noreferrer"
        className="flex items-center gap-1.5 rounded-lg border border-surface-border bg-white px-2.5 py-1 text-xs font-medium text-navy transition-colors hover:border-brand-300 hover:text-brand-600"
      >
        <ExternalLink className="h-3.5 w-3.5" />
        View existing bill
      </a>
      <button
        type="button"
        onClick={onSkip}
        disabled={disabled}
        data-testid="duplicate-skip"
        className="rounded-lg border border-surface-border bg-white px-2.5 py-1 text-xs font-medium text-navy transition-colors hover:border-brand-300 hover:text-brand-600 disabled:cursor-not-allowed disabled:opacity-40"
      >
        Skip this invoice
      </button>
      {children}
    </div>
  );
}

/** W-3070: says what was found, not that it is a duplicate. The footer button still creates it. */
export function SameLinesBanner({
  bill,
  disabled,
  onSkip,
}: {
  bill: SameLinesBill;
  disabled?: boolean;
  onSkip: () => void;
}) {
  const { shown } = useCostDisplay();
  const detail = [bill.date && fmtCalendarDate(bill.date), shown && fmt(bill.total)].filter(
    Boolean,
  );
  return (
    <div
      className="mt-2 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-2.5"
      data-testid="same-lines-banner"
    >
      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
      <div className="min-w-0 flex-1">
        <p className="text-xs text-amber-800">
          <span className="font-semibold">
            Same quantities, prices and total as {bill.number}
            {detail.length > 0 && ` (${detail.join(", ")})`}.
          </span>{" "}
          It may be the same bill, or a repeat delivery.
        </p>
        <BillActions billId={bill.billId} disabled={disabled} onSkip={onSkip} />
      </div>
    </div>
  );
}
