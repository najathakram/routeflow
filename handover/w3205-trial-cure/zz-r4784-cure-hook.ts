import * as React from "react";
import { flushSync } from "react-dom";
import { productByBarcode, SCAN_LOOKUP_TIMEOUT_MS } from "@/lib/barcode-resolve";

/**
 * W-3205: a wedge scan while the cursor is in a price or count box. The KEYS are read (no clock): digits typed one after
 * the other up to Enter that are, or END in, a product's barcode are a scan (see findScan). What was typed stays while the barcode is looked up;
 * on a hit the box gets its earlier value back and the product is added. Anything else stays typed.
 */

/** `before[i]` is the lines as they were before `digits[i]` was typed. */
type Run<L> = { el: Element; digits: string; before: L[][] };
type Hit = { i: number; code: string; product: any };
type Job<L> = { key?: string; who?: string; typed: L[]; before: L[][]; hit: Promise<Hit | null> };

/** GS1 check digit, as the API's hasValidGs1CheckDigit: weights 1, 3, 1, 3 from the last digit. */
const gs1Valid = (digits: string) =>
  [...digits].reverse().reduce((sum, d, i) => sum + Number(d) * (i % 2 ? 3 : 1), 0) % 10 === 0;

/** Whether the product stores this very code, leading zeros aside. */
function holds(product: any, code: string): boolean {
  const bare = (c: unknown) => String(c ?? "").replace(/^0+/, "");
  const rows: { code?: string }[] = product.barcodes ?? [];
  const stored = [product.barcode, product.sku, product.unitSku, ...rows.map((r) => r.code)];
  return stored.some((c) => bare(c) === bare(code));
}

const storesExactly = (p: any, code: string) =>
  [p.barcode, p.sku, p.unitSku, ...(p.barcodes ?? []).map((r: any) => r.code)].includes(code);

/**
 * The scan in the digits; null when there is none or a lookup fails. All of them finding a product is a scan; 12 to 14
 * of them with a good check digit and no product are an unknown barcode. Otherwise an ending (8 digits or more) counts
 * only when the product stores that very code, so the server's looser matches never add a product through an unknown
 * code's last digits; and when the next shorter ending is the same product, the zero rule took a typed digit (count 10,
 * then a scan): nothing is read as a scan.
 */
async function findScan(digits: string): Promise<Hit | null> {
  const lookup = (code: string) => productByBarcode(code, SCAN_LOOKUP_TIMEOUT_MS);
  try {
    for (let i = 0; digits.length - i >= 8; i++) {
      const code = digits.slice(i);
      const product = await lookup(code);
      if (!product) {
        if (i === 0 && code.length >= 12 && code.length <= 14 && gs1Valid(code)) return null;
        continue;
      }
      if (i === 0 && code[0] === "0" && !storesExactly(product, code)) return null;
      if (i > 0) {
        if ((await lookup(digits.slice(i + 1)))?.id === product.id) return null;
        if (!holds(product, code)) continue;
      }
      return { i, code, product };
    }
  } catch {
    // the typed digits stay
  }
  return null;
}

/** `lines` with what was typed (`from` against `to`) undone, on each line where all of it is still there. */
function undo<L extends { key: string }>(lines: L[], from: L[], to: L[], key?: string): L[] {
  return lines.map((line: any) => {
    if (line.key !== key) return line;
    const a: any = from.find((l) => l.key === line.key);
    const b: any = to.find((l) => l.key === line.key);
    if (!a || !b) return line;
    const keys = Object.keys({ ...a, ...b }).filter((k) => a[k] !== b[k]);
    if (keys.some((k) => line[k] !== a[k])) return line;
    return { ...line, ...Object.fromEntries(keys.map((k) => [k, b[k]])) };
  });
}

/** Spread the result on an element around the boxes. `lines` hold what the boxes show. */
export function useScanInNumberField<L extends { key: string }>(
  lines: L[],
  setLines: React.Dispatch<React.SetStateAction<L[]>>,
  add: (code: string, product: any) => void,
  off = false,
  who?: string,
) {
  const latest = React.useRef({ lines, add, off, who });
  latest.current = { lines, add, off, who };
  const run = React.useRef<Run<L> | null>(null);
  const jobs = React.useRef<Job<L>[]>([]);
  const wake = React.useRef<() => void>(undefined);

  async function resolve(el: HTMLInputElement, { digits, before }: Run<L>) {
    const key = el.closest<HTMLElement>("[data-line-key]")?.dataset.lineKey;
    const job = {
      key,
      who: latest.current.who,
      typed: latest.current.lines,
      before,
      hit: findScan(digits),
    };
    const text = el.value;
    el.select(); // the next scan replaces these digits
    jobs.current.push(job);
    const hits = await Promise.all(jobs.current.map((j) => j.hit));
    // never under a half-typed scan: its snapshots would take the added product back
    while (run.current) await new Promise<void>((r) => (wake.current = r));
    // the newest scan applies every one still waiting: newest first, so two in one box unwind
    if (jobs.current[jobs.current.length - 1] !== job) return;
    const done = jobs.current.splice(0);
    const untouched = el === document.activeElement && el.value === text;
    // Enter leaves a text box; left and re-entered, it also shows a restored value
    if (untouched && (el.type === "text" || hits.some(Boolean))) el.blur();
    if (!hits.some(Boolean) || latest.current.off) return;
    const restore = (from: L[]) =>
      done.reduceRight((acc, j, n) => {
        const hit = hits[n];
        return hit && j.who === latest.current.who
          ? undo(acc, j.typed, j.before[hit.i], j.key)
          : acc;
      }, from);
    flushSync(() => setLines(restore));
    if (untouched) {
      el.focus();
      el.select();
    }
    for (const hit of hits) if (hit) latest.current.add(hit.code, hit.product);
  }

  const reset = () => {
    run.current = null;
    wake.current?.();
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
