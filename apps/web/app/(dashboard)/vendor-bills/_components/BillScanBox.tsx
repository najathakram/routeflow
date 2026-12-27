"use client";

import * as React from "react";
import { useToast } from "@routeflow/ui/web";
import { DidYouMeanPicker } from "@/components/scan/DidYouMeanPicker";
import { SCAN_LOOKUP_TIMEOUT_MS } from "@/lib/barcode-resolve";
import { displayProductName } from "@/lib/product-display";
import { scheduleScannerRefocus } from "@/lib/refocus-scanner";
import { nextMark, resolveBillScan, type useBillScans } from "./bill-scan";
import type { ProductOption } from "./ProductCombobox";

/**
 * The one scan box above a supplier bill's lines (W-3266): New bill and a saved draft in Edit. Codes are looked up at
 * once and go on the bill one by one, in the order scanned, when the product is known.
 */
export function BillScanBox({
  scans: { waiting, setWaiting, lines },
  onProduct,
}: {
  scans: ReturnType<typeof useBillScans>;
  onProduct: (product: ProductOption, at: number) => void;
}) {
  const { toast } = useToast();
  const inputRef = React.useRef<HTMLInputElement>(null);
  const [text, setText] = React.useState("");
  // W-2561: near matches of a scanned code are a choice, never added by themselves
  const [near, setNear] = React.useState<{ code: string; matches: ProductOption[] }>();
  // Codes that added nothing: the toast goes, a code must not be lost with it.
  const [missed, setMissed] = React.useState<string[]>([]);
  const [last, setLast] = React.useState("");
  const tail = React.useRef<Promise<unknown>>(Promise.resolve());
  const open = React.useRef(true);
  React.useEffect(() => {
    open.current = true;
    lines.current = Promise.resolve();
    return () => {
      open.current = false; // the bill was closed: nothing lands on the next one
      setWaiting(0);
    };
  }, [lines, setWaiting]);

  const scan = (typed: string, picked?: ProductOption) => {
    const code = typed.trim();
    if (!code) return;
    // Cleared before the lookup: a wedge's next code must not join this one.
    setText("");
    setNear(undefined);
    setWaiting((n) => n + 1);
    const at = nextMark();
    const again = missed.includes(code); // only a scan made after "Not added" takes the code off it
    const before = tail.current;
    const lookup = picked ? { product: picked, miss: "" } : resolveBillScan(code);
    type Answer = Awaited<ReturnType<typeof resolveBillScan>>;
    const inTurn = async (): Promise<Answer> => {
      const answer = await lookup;
      await before;
      // A line looking up its own code goes first: its product must not take what the box counts.
      for (let own; own !== lines.current;) await (own = lines.current);
      return answer;
    };
    const late = new Promise<Answer>((done) =>
      setTimeout(done, 2 * SCAN_LOOKUP_TIMEOUT_MS, { miss: `Scan lookup failed for ${code}` }),
    );
    tail.current = Promise.race([inTurn(), late]).then(({ product, matches = [], miss }) => {
      if (!open.current) return;
      setWaiting((n) => n - 1);
      scheduleScannerRefocus(inputRef, 50);
      if (!product || again)
        setMissed((prev) => [...prev.filter((c) => c !== code), ...(product ? [] : [code])]);
      if (product) {
        setLast(displayProductName(product));
        return onProduct(product, at);
      }
      setNear({ code, matches });
      toast({ title: miss, variant: "error" });
    });
  };

  return (
    <div className="space-y-2">
      <label className="flex items-center gap-2 rounded-lg border border-dashed border-brand-300 bg-brand-50 px-3 py-2">
        <span className="sr-only shrink-0 text-xs font-medium text-brand-600 sm:not-sr-only">
          Scan item:
        </span>
        <input
          ref={inputRef}
          type="text"
          placeholder="Scan barcode or enter SKU"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              e.stopPropagation();
              scan(text);
            }
          }}
          className="min-w-0 flex-1 bg-transparent text-sm text-navy placeholder:text-navy/30 outline-none"
        />
      </label>
      <p aria-live="polite" className="text-xs text-navy/70">
        {waiting
          ? `Looking up ${waiting} ${waiting === 1 ? "code" : "codes"}…`
          : last && `Last scan: ${last}`}
      </p>
      {missed.length > 0 && (
        <div className="flex items-center gap-2 text-xs text-danger">
          <p className="min-w-0 break-words">Not added: {missed.join(", ")}</p>
          <button
            type="button"
            aria-label="Clear codes not added"
            onClick={() => {
              setMissed([]);
              inputRef.current?.focus();
            }}
            className="min-h-11 shrink-0 px-2 font-medium underline"
          >
            Clear
          </button>
        </div>
      )}
      {near && near.matches.length > 0 && (
        <DidYouMeanPicker
          matches={near.matches.map((p) => ({ id: p.id, name: displayProductName(p) }))}
          onConfirm={(m) =>
            scan(
              near.code,
              near.matches.find((p) => p.id === m.id),
            )
          }
          onCancel={() => {
            setNear(undefined);
            scheduleScannerRefocus(inputRef, 50);
          }}
        />
      )}
    </div>
  );
}
