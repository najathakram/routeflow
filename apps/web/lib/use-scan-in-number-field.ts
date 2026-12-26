import * as React from "react";
import { flushSync } from "react-dom";
import { productByBarcode, SCAN_LOOKUP_TIMEOUT_MS } from "./barcode-resolve";

/**
 * W-3205: a wedge scan while the cursor is in a price or count box. The KEYS are read (no clock): digits typed one after
 * the other up to Enter that END in a product's barcode are a scan. The box gets its value back and the product is added.
 * Anything else stays typed.
 */

/** `before[i]` is the lines as they were before `digits[i]` was typed. */
type Run<L> = { el: EventTarget; digits: string; before: L[][] };

/** Spread the result on an element around the boxes. `lines` hold what the boxes show. */
export function useScanInNumberField<L extends { key: string }>(
  lines: L[],
  setLines: React.Dispatch<React.SetStateAction<L[]>>,
  add: (code: string, product: any) => void,
  off = false,
) {
  const latest = React.useRef({ lines, add });
  latest.current = { lines, add };
  const run = React.useRef<Run<L> | null>(null);
  const touched = React.useRef(0);

  /** Move the lines from one state to another, leaving every field that was changed since. */
  const move = (from: L[], to: L[]) =>
    setLines((prev) =>
      prev.map((line) => {
        const a: any = from.find((l) => l.key === line.key);
        const b: any = to.find((l) => l.key === line.key);
        if (!a || !b || a === b) return line;
        const next: any = { ...line };
        for (const k of Object.keys({ ...a, ...b })) if (next[k] === a[k]) next[k] = b[k];
        return next;
      }),
    );

  async function resolve(el: HTMLInputElement, { digits, before }: Run<L>) {
    const typed = latest.current.lines;
    // left and re-entered, so a decimal box shows the restored value, selected
    el.blur();
    flushSync(() => move(typed, before[0]));
    el.focus();
    el.select();
    const at = touched.current;
    for (let i = 0; digits.length - i >= 8; i++) {
      const code = digits.slice(i);
      let product: any;
      try {
        product = await productByBarcode(code, SCAN_LOOKUP_TIMEOUT_MS);
      } catch {
        break;
      }
      if (!product) continue;
      move(before[0], before[i]);
      latest.current.add(code, product);
      return;
    }
    // Enter leaves a text box, when nothing was done since. Left first, so it then shows the typed value.
    if (at === touched.current && el.type === "text" && document.activeElement === el) el.blur();
    move(before[0], typed);
  }

  const reset = () => {
    touched.current++;
    run.current = null;
  };
  return {
    onBlurCapture: reset,
    onMouseDownCapture: reset,
    onKeyDownCapture(e: React.KeyboardEvent) {
      if (e.key === "Shift" || e.key === "CapsLock") return;
      const el = e.target as HTMLInputElement;
      const last = run.current?.el === el ? run.current : null;
      reset();
      const box = el.type === "number" || el.getAttribute("inputmode") === "decimal";
      if (off || !box || e.ctrlKey || e.metaKey || e.altKey) return;
      if (/^\d$/.test(e.key)) {
        run.current = {
          el,
          digits: (last?.digits ?? "") + e.key,
          before: [...(last?.before ?? []), latest.current.lines],
        };
      } else if (e.key === "Enter" && last && last.digits.length >= 8) {
        e.preventDefault();
        e.stopPropagation();
        void resolve(el, last);
      }
    },
  };
}
