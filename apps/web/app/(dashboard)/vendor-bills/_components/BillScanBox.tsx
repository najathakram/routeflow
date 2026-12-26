"use client";

import * as React from "react";
import { useToast } from "@routeflow/ui/web";
import { DidYouMeanPicker } from "@/components/scan/DidYouMeanPicker";
import { displayProductName } from "@/lib/product-display";
import { scheduleScannerRefocus } from "@/lib/refocus-scanner";
import { resolveBillScan } from "./bill-scan";
import type { ProductOption } from "./ProductCombobox";

/** The one scan box above a supplier bill's lines (W-3266): New bill and a saved draft in Edit. */
export function BillScanBox({
  inputRef: scanInputRef,
  onProduct,
}: {
  inputRef: React.RefObject<HTMLInputElement | null>;
  onProduct: (product: ProductOption) => void;
}) {
  const { toast } = useToast();
  const [text, setText] = React.useState("");
  // W-2561: near matches of a scanned code are a choice, never added by themselves
  const [matches, setMatches] = React.useState<ProductOption[]>([]);

  const scan = async (code: string, picked?: ProductOption) => {
    if (!code.trim() && !picked) return;
    // Cleared before the lookup: a wedge's next code must not join this one.
    setText("");
    setMatches([]);
    let product = picked;
    if (!product) {
      const found = await resolveBillScan(code);
      product = found.product;
      if (!product) {
        setMatches(found.matches ?? []);
        toast({ title: found.miss, variant: "error" });
        // A miss comes back to the box and its choices.
        scheduleScannerRefocus(scanInputRef, 50);
        return;
      }
    }
    onProduct(product);
    // After an add the page stays on the line.
    scheduleScannerRefocus(scanInputRef, 50, { preventScroll: true });
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 rounded-lg border border-dashed border-brand-300 bg-brand-50 px-3 py-2">
        <span className="sr-only shrink-0 text-xs font-medium text-brand-600 sm:not-sr-only">
          Scan item:
        </span>
        <input
          ref={scanInputRef}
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
      </div>
      {matches.length > 0 && (
        <DidYouMeanPicker
          matches={matches.map((p) => ({ id: p.id, name: displayProductName(p) }))}
          onConfirm={(m) =>
            scan(
              "",
              matches.find((p) => p.id === m.id),
            )
          }
          onCancel={() => {
            setMatches([]);
            scheduleScannerRefocus(scanInputRef, 50);
          }}
        />
      )}
    </div>
  );
}

/** Scroll the line a scan touched into view: set `at.current` in the same update that changes `rows`. */
export function useScrollToScanned(rows: unknown, packInputId: string) {
  const at = React.useRef<number | null>(null);
  React.useEffect(() => {
    if (at.current === null) return;
    const line = document
      .getElementById(`${packInputId}-${at.current}`)
      ?.closest("[data-bill-line]");
    line?.scrollIntoView?.({ block: "nearest" });
    at.current = null;
  }, [rows, packInputId]);
  return at;
}
