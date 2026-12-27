import * as React from "react";
import { flushSync } from "react-dom";
import { productByBarcode, SCAN_LOOKUP_TIMEOUT_MS } from "./barcode-resolve";

/**
 * W-3205: a wedge scan while the cursor is in a price or count box. The KEYS are read (no clock): digits typed one after
 * the other up to Enter that are, or END in, a product's barcode are a scan (see findScan). What was typed stays while
 * the barcode is looked up; on a hit the box gets its earlier value back and the product is added, but never while the
 * next number is being typed: then at its Enter, or when the box is left. Anything else stays typed.
 */

/** `before[i]` is the lines as they were before `digits[i]` was typed; `cents`: they follow a decimal point. */
type Run<L> = { el: EventTarget; digits: string; before: L[][]; cents: boolean };
type Hit = { i: number; code: string; product: any };
type Job<L> = { key?: string; who?: string; typed: L[]; before: L[][]; hit: Promise<Hit | null> };

/** GS1 check digit, as the API's hasValidGs1CheckDigit: weights 1, 3, 1, 3 from the last digit. */
const gs1Valid = (digits: string) =>
  [...digits].reverse().reduce((sum, d, i) => sum + Number(d) * (i % 2 ? 3 : 1), 0) % 10 === 0;

/** Whether the product stores this very code, leading zeros aside unless `exact`. */
function holds(product: any, code: string, exact = false): boolean {
  const bare = (c: unknown) => String(c ?? "").replace(exact ? "" : /^0+/, "");
  const rows: { code?: string }[] = product.barcodes ?? [];
  const stored = [product.barcode, product.sku, product.unitSku, ...rows.map((r) => r.code)];
  return stored.some((c) => bare(c) === bare(code));
}

/**
 * The scan in the digits; null when there is none or a lookup fails. All of them finding a product is a scan; 12 to 14
 * of them with a good check digit and no product are an unknown barcode. Otherwise an ending (8 digits or more) counts
 * only when the product stores that very code, so the server's looser matches never add a product through an unknown
 * code's last digits; and when the next shorter ending is the same product, the zero rule took a typed digit (count 10,
 * then a scan): nothing is read as a scan.
 * A 0 in front that no product stores is a typed 0 (a free item) only before a full 8-digit barcode; before any other
 * code the scanner may have sent it, so the digits stay. After a decimal point (`cents`) a 0 is always typed.
 */
async function findScan(digits: string, cents: boolean): Promise<Hit | null> {
  const lookup = (code: string) => productByBarcode(code, SCAN_LOOKUP_TIMEOUT_MS);
  try {
    for (let i = 0; digits.length - i >= 8; i++) {
      const code = digits.slice(i);
      const product = await lookup(code);
      if (!product) {
        if (i === 0 && code.length >= 12 && code.length <= 14 && gs1Valid(code)) return null;
        continue;
      }
      const zeros = !cents && /^0*$/.test(digits.slice(0, i));
      if (zeros && code[0] === "0" && !holds(product, code, true)) continue;
      if (i > 0) {
        if (zeros && (code.length !== 8 || digits.length > 11 || !gs1Valid(code))) return null;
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

/** `lines` with what was typed (`from` against `to`) undone on the line `key`, where all of it is still there. */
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

/**
 * Spread the result on an element around the boxes. `lines` hold what the boxes show, `rows` their elements. `reprice`
 * runs when a value came back after `who` (the customer) changed.
 */
export function useScanInNumberField<L extends { key: string }>(
  lines: L[],
  setLines: React.Dispatch<React.SetStateAction<L[]>>,
  add: (code: string, product: any) => void,
  more: {
    rows: React.RefObject<Map<string, HTMLElement>>;
    off?: boolean;
    who?: string;
    reprice?: () => void;
  },
) {
  const latest = React.useRef({ lines, add, ...more });
  latest.current = { lines, add, ...more };
  const run = React.useRef<Run<L> | null>(null);
  const jobs = React.useRef<Job<L>[]>([]);
  /** The answered scans, held while the next number is being typed. */
  const held = React.useRef<() => void>(undefined);

  async function resolve(el: HTMLInputElement, { digits, before, cents }: Run<L>) {
    const { lines: typed, who, rows } = latest.current;
    const key = [...rows.current].find(([, row]) => row.contains(el))?.[0];
    const job = { key, who, typed, before, hit: findScan(digits, cents) };
    const text = el.value;
    el.select(); // the next scan replaces these digits
    jobs.current.push(job);
    held.current = undefined; // they go with this one
    const hits = await Promise.all(jobs.current.map((j) => j.hit));
    // the newest scan applies every one still waiting: newest first, so two in one box unwind
    if (jobs.current[jobs.current.length - 1] !== job) return;
    held.current = () => apply(el, text, hits);
    if (!run.current) flush();
  }

  function flush() {
    const go = held.current;
    held.current = undefined;
    go?.();
  }

  function apply(el: HTMLInputElement, text: string, hits: (Hit | null)[]) {
    const done = jobs.current.splice(0);
    if (latest.current.off) return;
    const untouched = el === document.activeElement && el.value === text;
    // Enter leaves a text box; left and re-entered, it also shows a restored value
    if (untouched && (el.type === "text" || hits.some(Boolean))) el.blur();
    if (!hits.some(Boolean)) return;
    const restore = (from: L[]) =>
      done.reduceRight((acc, j, n) => {
        const hit = hits[n];
        return hit ? undo(acc, j.typed, j.before[hit.i], j.key) : acc;
      }, from);
    flushSync(() => setLines(restore));
    if (done.some((j) => j.who !== latest.current.who)) latest.current.reprice?.();
    if (untouched) {
      el.focus();
      el.select();
    }
    for (const hit of hits) if (hit) latest.current.add(hit.code, hit.product);
  }

  const leave = () => {
    run.current = null;
    flush();
  };
  return {
    onBlurCapture: leave,
    onMouseDownCapture(e: React.MouseEvent) {
      leave();
      const el = e.target;
      // a click into the box of a waiting scan starts it anew, as after any Enter: the next digits replace, not join
      if (jobs.current.length && el instanceof HTMLInputElement && el === document.activeElement)
        el.blur();
    },
    onKeyDownCapture(e: React.KeyboardEvent) {
      if (e.key === "Shift" || e.key === "CapsLock") return;
      const el = e.target as HTMLInputElement;
      const last = run.current?.el === el ? run.current : null;
      const box = el.type === "number" || el.getAttribute("inputmode") === "decimal";
      const plain = box && !more.off && !e.ctrlKey && !e.metaKey && !e.altKey;
      if (plain && /^\d$/.test(e.key)) {
        run.current = {
          el,
          digits: (last?.digits ?? "") + e.key,
          before: [...(last?.before ?? []), latest.current.lines],
          cents: !!last?.cents,
        };
      } else if (plain && /^[.,]$/.test(e.key)) {
        run.current = { el, digits: "", before: [], cents: true };
      } else if (plain && e.key === "Enter" && last && last.digits.length >= 8) {
        e.preventDefault();
        e.stopPropagation();
        run.current = null;
        void resolve(el, last);
      } else leave();
    },
  };
}
