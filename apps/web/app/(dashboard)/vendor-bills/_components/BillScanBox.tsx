import * as React from "react";
import { useToast } from "@routeflow/ui/web";
import { DidYouMeanPicker } from "@/components/scan/DidYouMeanPicker";
import { displayProductName } from "@/lib/product-display";
import { scheduleScannerRefocus } from "@/lib/refocus-scanner";
import { resolveBillScan } from "./bill-scan";
import type { ProductOption } from "./ProductCombobox";

/**
 * The scan box of New bill and of a saved draft in Edit (W-3341). An answer that comes after the box is gone adds
 * nothing.
 */
export function BillScanBox({
  onAdd,
  onWaiting,
  onMiss,
  saveWaits,
  busy,
  timeoutMs,
}: {
  onAdd: (product: ProductOption) => void;
  /** How many lookups are out; told in the same step as `onAdd`. */
  onWaiting?: (lookups: number) => void;
  /** A code was not added. */
  onMiss?: () => void;
  /** A Save is waiting for the lookups. */
  saveWaits?: boolean;
  /** A save is on its way: no scan is taken. */
  busy?: boolean;
  /** A lookup's deadline, for a page whose Save waits for it. */
  timeoutMs?: number;
}) {
  const { toast } = useToast();
  const [scanInput, setScanInput] = React.useState("");
  const [lookingUp, setLookingUp] = React.useState(0); // scans without an answer yet
  // W-2561: near matches of a scanned code: a choice (`picked`), never added by themselves
  const [scanMatches, setScanMatches] = React.useState<ProductOption[]>([]);
  const scanInputRef = React.useRef<HTMLInputElement>(null);
  const out = React.useRef(0);
  // Read when a lookup answers, which is after the render that sent it.
  const saveWaitsRef = React.useRef(saveWaits);
  saveWaitsRef.current = saveWaits;
  const gone = React.useRef(false);
  React.useEffect(() => {
    gone.current = false;
    return () => void (gone.current = true);
  }, []);

  function count(step: 1 | -1) {
    out.current += step;
    setLookingUp(out.current);
    onWaiting?.(out.current);
  }

  function add(product: ProductOption) {
    setScanMatches([]);
    onAdd(product);
    scheduleScannerRefocus(scanInputRef, 50);
  }

  async function handleBillScan(code: string) {
    if (!code.trim() || busy) return;
    setScanInput(""); // before the lookup: a scanner's next code must not join this one
    setScanMatches([]);
    count(1);
    const { product, matches, miss } = await resolveBillScan(code, { timeoutMs });
    if (!gone.current) count(-1);
    if (product) {
      if (!gone.current) add(product);
      return;
    }
    toast({
      title: miss,
      variant: "error",
      ...(saveWaitsRef.current && !gone.current
        ? { description: "The bill isn't saved yet. Save again to save it without this item." }
        : {}),
    });
    if (gone.current) return;
    setScanMatches(matches ?? []);
    onMiss?.();
    scheduleScannerRefocus(scanInputRef, 50);
  }

  return (
    <>
      {/* ── Barcode scan strip ── */}
      <div className="flex items-center gap-2 rounded-lg border border-dashed border-brand-300 bg-brand-50 px-3 py-2">
        <span className="text-xs font-medium text-brand-600 shrink-0">Scan item:</span>
        <input
          ref={scanInputRef}
          type="text"
          placeholder="Scan barcode or enter SKU then Enter…"
          value={scanInput}
          readOnly={busy}
          onChange={(e) => setScanInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              e.stopPropagation();
              handleBillScan(scanInput);
            }
          }}
          className="min-w-0 flex-1 bg-transparent text-sm text-navy placeholder:text-navy/30 outline-none"
        />
        <small aria-live="polite">{lookingUp > 0 && "Looking up…"}</small>
      </div>
      {scanMatches.length > 0 && (
        <DidYouMeanPicker
          matches={scanMatches.map((p) => ({ id: p.id, name: displayProductName(p) }))}
          onConfirm={(m) => {
            const picked = scanMatches.find((p) => p.id === m.id);
            if (!picked || busy) return;
            setScanInput(""); // what is left in the box must not join the next scan
            add(picked);
          }}
          onCancel={() => {
            setScanMatches([]);
            scheduleScannerRefocus(scanInputRef, 50);
          }}
        />
      )}
    </>
  );
}
