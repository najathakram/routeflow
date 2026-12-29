import * as React from "react";
import { BarcodeScannerButton } from "@/components/BarcodeScannerButton";
import { DidYouMeanPicker } from "@/components/scan/DidYouMeanPicker";
import { displayProductName } from "@/lib/product-display";
import { scheduleScannerRefocus } from "@/lib/refocus-scanner";
import { resolveBillScan } from "./bill-scan";
import type { ProductOption } from "./ProductCombobox";
import type { useBillScans } from "./use-bill-scans";

/** The scan box of New bill and of a saved draft in Edit (W-3341, W-3302). */
export function BillScanBox({
  scans,
  onAdd,
  busy,
}: {
  scans: ReturnType<typeof useBillScans>;
  onAdd: (product: ProductOption) => void;
  /** A save is on its way: no scan is taken. */
  busy?: boolean;
}) {
  const [scanInput, setScanInput] = React.useState("");
  // W-2561: near matches of a scanned code: a choice (`picked`), never added by themselves; the oldest is asked first
  const [offers, setOffers] = React.useState<
    Array<{ code: string; matches: ProductOption[]; source?: "field" }>
  >([]);
  const offer = offers[0];
  const scanInputRef = scans.box;

  // No `source` is a camera: the cursor stays out of the box, or a phone opens its keyboard.
  function add(product: ProductOption, source?: "field") {
    onAdd(product);
    scans.setAdded(displayProductName(product));
    if (source) scheduleScannerRefocus(scanInputRef, 50);
  }

  async function scan(code: string, source?: "field") {
    if (!code.trim() || busy) return;
    const find = resolveBillScan(code, scans);
    const matches = await scans.place(code, find, (product) => add(product, source));
    if (!matches) return;
    if (matches.length) setOffers((prev) => [...prev, { code, matches, source }]);
    if (source) scheduleScannerRefocus(scanInputRef, 50);
  }

  return (
    <>
      {/* ── Barcode scan strip ── */}
      <div>
        <div className="flex items-center gap-2 rounded-lg border border-dashed border-brand-300 bg-brand-50 px-3 py-2">
          <span className="text-xs font-medium text-brand-600 shrink-0">Scan item:</span>
          <input
            id="vb-scan"
            ref={scanInputRef}
            type="text"
            aria-label="Scan barcode or enter SKU then Enter…"
            placeholder="Scan barcode or SKU" // fits at 390 px
            value={scanInput}
            readOnly={busy}
            onChange={(e) => setScanInput(e.target.value)}
            onKeyDown={(e) => {
              // Some scanners end with Tab. In an empty box it goes on to the next field.
              const tab = e.key === "Tab" && !e.shiftKey && !busy && scanInput.trim();
              if (e.key !== "Enter" && !tab) return;
              e.preventDefault();
              e.stopPropagation();
              if (busy) return;
              setScanInput(""); // before the lookup: a scanner's next code must not join this one
              scan(scanInput, "field");
            }}
            className="min-w-0 flex-1 bg-transparent text-sm text-navy placeholder:text-navy/30 outline-none"
          />
          <BarcodeScannerButton onScan={scan} disabled={busy} title="Scan with the camera" />
        </div>
        <p aria-live="polite" className="min-h-4 break-words px-3 text-xs text-navy/70">
          {scans.looking ? "Looking up…" : scans.added && `Added ${scans.added}`}
        </p>
      </div>
      {offer && (
        <div className="space-y-1">
          <p className="break-words text-xs text-navy/70">
            {offer.code}
            {offers.length > 1 && ` · ${offers.length - 1} more after this`}
          </p>
          <DidYouMeanPicker
            matches={offer.matches.map((p) => ({ id: p.id, name: displayProductName(p) }))}
            onConfirm={(m) => {
              const picked = offer.matches.find((p) => p.id === m.id);
              if (!picked || busy) return;
              setScanInput(""); // what is left in the box must not join the next scan
              setOffers((prev) => prev.slice(1));
              add(picked, offer.source);
            }}
            onCancel={() => {
              setOffers((prev) => prev.slice(1));
              if (offer.source) scheduleScannerRefocus(scanInputRef, 50);
            }}
          />
        </div>
      )}
    </>
  );
}
