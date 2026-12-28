import * as React from "react";
import type { LineItemState } from "./_components/use-sale-submit";

/**
 * W-3205: says so when a barcode seems to have been scanned into a number box of a line. It only watches: no line, cursor,
 * click or Tab stop changes. The words go as soon as any line changes.
 */
export function useScanSlip(items: LineItemState[]) {
  const run = React.useRef<{ box: Element; digits: number }>(undefined);
  const [slip, setSlip] = React.useState<{ items: LineItemState[]; name: string }>();

  const watch = (name: string) => (e: React.KeyboardEvent) => {
    const box = e.target as Element;
    const digits = run.current?.box === box ? run.current.digits : 0;
    run.current = undefined;
    if (!box.matches("[type=number], [inputmode=decimal]")) return;
    if (/^\d$/.test(e.key)) run.current = { box, digits: digits + 1 };
    // no price or count that can be sold has 8 digits in a row
    else if (digits >= 8 && (e.key === "Enter" || e.key === "Tab")) setSlip({ items, name });
  };

  const note = (
    <div role="status" className="pointer-events-none absolute inset-x-0 bottom-full">
      {slip?.items === items && (
        <p className="border-t border-surface-border bg-white px-4 py-1.5 text-xs font-medium text-danger">
          It looks like a barcode was scanned into the line {slip.name}. Check its price and count.
          To add a product, scan it in the scan field.
        </p>
      )}
    </div>
  );

  return { watch, note };
}
