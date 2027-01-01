import { cn } from "@routeflow/ui/web";
import { Cost } from "./cost/CostDisplay";
import type { ScanLineUnit } from "@/lib/scan-line-units";
import type { PieceSnapshot, BillLineDenomination } from "@/lib/scan-line-units";

const fmt = (n: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(n);

/**
 * Boxes/Pieces toggle of a scanned bill line. The unit is DERIVED from packSize > 1.
 * W-2149: while `undecided` (boxed product, no printed pack) neither side is selected.
 */
export function ScanLineUnitToggle({
  item,
  unit,
  undecided,
  hint,
  onUnit,
  onPpb,
}: {
  item: {
    ppbDraft?: number | null;
    ppbError?: boolean;
    preConvert?: PieceSnapshot;
    unitWarning?: BillLineDenomination["warning"];
  };
  unit: ScanLineUnit;
  undecided: boolean;
  hint: number | null;
  onUnit: (unit: ScanLineUnit) => void;
  onPpb: (n: number | null) => void;
}) {
  return (
    <div className="mt-1 flex flex-col items-end gap-1">
      <div className="flex items-center gap-1.5">
        <div className="inline-flex overflow-hidden rounded border border-surface-border text-[10px] font-medium">
          <button
            type="button"
            onClick={() => onUnit("pieces")}
            className={cn(
              "px-1.5 py-0.5 transition-colors",
              !undecided && unit === "pieces"
                ? "bg-brand-500 text-white"
                : "text-navy/60 hover:bg-surface-raised",
            )}
          >
            Pieces
          </button>
          <button
            type="button"
            onClick={() => onUnit("boxes")}
            className={cn(
              "px-1.5 py-0.5 transition-colors",
              !undecided && unit === "boxes"
                ? "bg-brand-500 text-white"
                : "text-navy/60 hover:bg-surface-raised",
            )}
          >
            Boxes
          </button>
        </div>
        <div
          className="flex items-center gap-1 text-[10px] text-navy/60"
          title="Units per case — Boxes prices the CASE; receiving converts to pieces"
        >
          <span>×</span>
          <input
            type="number"
            min="2"
            step="1"
            inputMode="numeric"
            value={item.ppbDraft ?? (undecided ? (hint ?? "") : "")}
            placeholder="—"
            onChange={(e) => {
              const n = parseInt(e.target.value, 10);
              onPpb(Number.isFinite(n) && n > 0 ? n : null);
            }}
            className="w-10 rounded border border-surface-border px-1 py-0.5 text-right text-[10px] tabular-nums text-navy placeholder:text-navy/30 focus:outline-none focus:ring-1 focus:ring-brand-500 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
          />
          <span>pcs</span>
        </div>
      </div>
      {undecided && (
        <span className="max-w-[9rem] text-right text-[10px] font-medium text-amber-600">
          Choose Boxes or Pieces (units per case{hint ? `: ${hint}` : ""})
        </span>
      )}
      {item.ppbError && (
        <span className="text-[10px] font-medium text-red-600">
          Units per case must be 2 or more
        </span>
      )}
      {unit === "boxes" && item.preConvert && (
        <span className="text-[10px] text-navy/50">
          from {item.preConvert.qtyPieces} pcs @{" "}
          {item.preConvert.costPerPiece ? (
            <Cost>{fmt(item.preConvert.costPerPiece)}</Cost>
          ) : (
            fmt(item.preConvert.costPerPiece)
          )}
        </span>
      )}
      {item.unitWarning === "NOT_DIVISIBLE" && (
        <span
          className="text-[10px] font-medium text-amber-600"
          title="This piece count doesn't divide evenly into cases — kept as pieces so stock never drifts."
        >
          Not divisible — kept as pieces
        </span>
      )}
      {item.unitWarning === "PPB_MISMATCH" && (
        <span
          className="text-[10px] font-medium text-amber-600"
          title="The linked product's catalog case size differs from the case size on screen — the on-screen value is used."
        >
          Case size differs from catalog
        </span>
      )}
    </div>
  );
}
