import * as React from "react";
import { flushSync } from "react-dom";
import { BarcodeScannerButton } from "@/components/BarcodeScannerButton";
import { DidYouMeanPicker } from "@/components/scan/DidYouMeanPicker";
import { displayProductName } from "@/lib/product-display";
import { scheduleScannerRefocus } from "@/lib/refocus-scanner";
import { askRest, codeLike, createScanRest, type Piece, PRESS_ALL } from "@/lib/scan-rest";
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
  const onRest = React.useRef(rested);
  onRest.current = rested;
  const [rest] = React.useState(() => createScanRest((run) => onRest.current(run)));
  React.useEffect(() => rest.end, [rest]);
  scans.ask.current = press;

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
  async function rested(run: Piece[], enter = false) {
    const texts = run.map((p) => p.text);
    const codes = texts.filter(codeLike);
    if (!(codes.length || enter) || busy) return scans.setStatus(PRESS_ALL);
    const asked = askRest(run, (code) => resolveBillScan(code, scans), scans.timeoutMs, enter);
    const find = asked.then((product) => ({ product, miss: "" }));
    const take = (answers: Awaited<typeof asked>) => {
      // Not before their turn: an older scan's message would name one that counts a moment later.
      answers.forEach((a) => a.of.forEach((p) => (p.why = a.why)));
      const press = enter || scans.pressed(); // Create or Save says that a code is whole, as Enter does
      const hit = (a: (typeof answers)[number]) => (press ? a.saved : a.product);
      const stay = answers.filter((a) => !hit(a) || !rest.take(a.of, enter));
      answers.forEach((a) => !stay.includes(a) && add(hit(a)!));
      const why = rest.why();
      if (why) scans.setStatus((was) => (stay.length < answers.length ? `${was}. ${why}` : why));
      if (press) {
        // With other text in the box, the press asks next about all that is left.
        if (!enter && !rest.all().every((p) => codeLike(p.text))) return;
        const off = stay.filter((a) => a.code && a.of.some(rest.has));
        off.forEach((a) => a.of.forEach((p) => scans.named.current.add(p)));
        return off.map((a) => a.code).join(", ");
      }
      const named = stay.some((a) => a.code && a.of.some(rest.has)) ? rest.left() : [];
      return named.map((p) => p.text.trim()).join(", ");
    };
    const quiet = { run, calm: rest.calm, left: () => run.some(rest.has) };
    const title = codes.length < run.length && enter ? texts.join("") : codes.join(", ");
    await scans.place(title, find, take, quiet);
    // At once: an Enter that comes now must not find the code in the box again. After `place`, which a Save may wait for.
    flushSync(() => setScanInput(rest.text()));
  }

  /** Create or Save: any text left in the box is looked up as after Enter, once what is out has answered (or `late`). */
  function press(late?: boolean) {
    if (busy) return;
    if (scans.open() && !late) return rest.now();
    const run = rest.all().filter((p) => !scans.named.current.has(p) && !scans.open(p));
    if (run.some((p) => p.text.trim())) void rested(run, true);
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
          {scans.looking ? "Looking up…" : scans.status}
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
