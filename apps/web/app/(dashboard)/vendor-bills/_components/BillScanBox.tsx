import * as React from "react";
import { flushSync } from "react-dom";
import { BarcodeScannerButton } from "@/components/BarcodeScannerButton";
import { DidYouMeanPicker } from "@/components/scan/DidYouMeanPicker";
import { displayProductName } from "@/lib/product-display";
import { scheduleScannerRefocus } from "@/lib/refocus-scanner";
import {
  askRest,
  codeLike,
  createScanRest,
  PIECE_GAP_MS,
  type Piece,
  PRESS_ALL,
} from "@/lib/scan-rest";
import { isScanKey, startsScanRun } from "@/lib/scan-run";
import { restoreValue } from "@/lib/use-grid-nav";
import { resolveBillScan } from "./bill-scan";
import type { ProductOption } from "./ProductCombobox";
import type { useBillScans } from "./use-bill-scans";

const QUICK_MS = 50; // nobody types this fast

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
  const onRest = React.useRef(rested);
  onRest.current = rested;
  const [rest] = React.useState(() => createScanRest((run) => onRest.current(run)));
  React.useEffect(() => rest.end, [rest]);
  // A scan with the cursor in no field, or in a list or a date, comes here (the till's rule, lib/scan-run).
  React.useEffect(() => {
    let run = { text: "", at: 0, was: "", quick: true };
    const onKey = (e: KeyboardEvent) => {
      const [box, el] = [scanInputRef.current, e.target as HTMLInputElement];
      if (!box || e.defaultPrevented || !isScanKey(e) || box.closest('[aria-hidden="true"]'))
        return;
      if (startsScanRun(e)) return box.focus(); // the browser types the key there
      if (!el.matches("select, [type=date]")) return;
      const gap = e.timeStamp - run.at;
      if (gap > PIECE_GAP_MS) run = { text: "", at: 0, was: el.value, quick: true };
      else if (gap > QUICK_MS) run.quick = false;
      run = { ...run, text: run.text + e.key, at: e.timeStamp };
      // A date has 8 digits, so 8 typed fast by hand are still a date.
      if (run.text.replace(/\D/g, "").length < (run.quick ? 8 : 9)) return;
      e.preventDefault();
      if (el.value !== run.was) restoreValue(el, run.was);
      box.focus();
      restoreValue(box, run.text);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [scanInputRef]);
  scans.ask.current = (late) => {
    if (!late) rest.now();
    return rest.text().trim();
  };

  // No `source` is a camera: the cursor stays out of the box, or a phone opens its keyboard.
  function add(product: ProductOption, source?: "field") {
    onAdd(product);
    scans.setStatus(`Added ${displayProductName(product)}`);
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

  /** W-3592: the keys stopped without an end key. What is exactly a saved code counts and leaves the box, no more. */
  async function rested(run: Piece[]) {
    const codes = run.map((p) => p.text).filter(codeLike);
    if (!codes.length || busy) return scans.setStatus(PRESS_ALL);
    const asked = askRest(run, (code) => resolveBillScan(code, scans), scans.timeoutMs);
    const find = asked.then((product) => ({ product, miss: "" }));
    const take = (answers: Awaited<typeof asked>) => {
      // Not before their turn: an older scan's message would name one that counts a moment later.
      answers.forEach((a) => a.of.forEach((p) => (p.why = a.why)));
      const stay = answers.filter((a) => !a.product || !rest.take(a.of));
      answers.forEach((a) => a.product && !stay.includes(a) && add(a.product));
      const why = rest.why();
      if (why) scans.setStatus((was) => (stay.length < answers.length ? `${was}. ${why}` : why));
      const named = stay.some((a) => a.code && a.of.some(rest.has)) ? rest.left() : [];
      return named.map((p) => p.text.trim()).join(", ");
    };
    const quiet = { calm: rest.calm, left: () => run.some(rest.has) };
    await scans.place(codes.join(", "), find, take, quiet);
    // At once: an Enter that comes now must not find the code in the box again. After `place`, which a Save may wait for.
    flushSync(() => setScanInput(rest.text()));
  }

  return (
    <>
      {/* ── Barcode scan strip ── */}
      <div>
        <div className="flex items-center gap-2 rounded-lg border border-dashed border-brand-300 bg-brand-50 px-3 py-2">
          <span className="text-xs font-medium text-brand-600 shrink-0">Scan item:</span>
          <input
            ref={scanInputRef}
            type="text"
            aria-label="Scan barcode or enter SKU then Enter…"
            placeholder="Scan barcode or SKU" // fits at 390 px
            value={scanInput}
            readOnly={busy}
            onChange={(e) => {
              rest.push(e.target.value, e.timeStamp);
              setScanInput(e.target.value);
              // PRESS_ALL is said once, not at every key.
              if (!e.target.value || scans.status !== PRESS_ALL) scans.setStatus("");
            }}
            onBlur={rest.now}
            onKeyDown={(e) => {
              // Some scanners end with Tab. In an empty box it goes on to the next field.
              const tab = e.key === "Tab" && !e.shiftKey && !busy && scanInput.trim();
              if (e.key !== "Enter" && !tab) return;
              e.preventDefault();
              e.stopPropagation();
              if (busy) return;
              rest.end();
              setScanInput(""); // before the lookup: a scanner's next code must not join this one
              scan(scanInput, "field");
            }}
            className="min-w-0 flex-1 bg-transparent text-sm text-navy placeholder:text-navy/30 outline-none"
          />
          <BarcodeScannerButton onScan={scan} disabled={busy} title="Scan with the camera" />
        </div>
        <p aria-live="polite" className="min-h-4 break-words px-3 text-xs text-navy/70">
          {busy ? "Saving, scan again in a moment" : scans.looking ? "Looking up…" : scans.status}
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
              if (!scans.looking) {
                rest.end();
                setScanInput(""); // what is left in the box must not join the next scan
              }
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
