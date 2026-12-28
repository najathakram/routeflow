import * as React from "react";
import { productByBarcode, SCAN_LOOKUP_TIMEOUT_MS } from "./barcode-resolve";

/**
 * W-3205: a wedge scan while the cursor is in a price or count box. The KEYS are read (no clock): digits typed one after
 * the other up to Enter that are a product's barcode are a scan (see findScan). At Enter the cursor goes to the scan
 * field, so the next scan lands there. What was typed stays until the answer: on a hit the box gets its earlier value
 * back and the product is added; anything else stays typed and the cursor goes. Nothing waits for that answer.
 */

type Change<L> = (lines: L[]) => L[];
/** The lines, how many products had been placed on them, and whether scans were off. */
type Moment<L> = { lines: L[]; placed: number; off: boolean };
/** `before[i]` is the moment before `digits[i]` was typed; `cents`: they follow a decimal point. */
type Run<L> = { el: EventTarget; digits: string; before: Moment<L>[]; cents: boolean };
type Hit = { i: number; code: string; product: any };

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
 * The scan in the digits; null when there is none or a lookup fails, and then they stay typed. All of them finding a
 * product is a scan. After a decimal point (`cents`) one or two may be the typed price's own; the rest counts when it has
 * 12 digits or more and a good check digit and the product stores that very code, unless the next shorter ending is the
 * same product too: then a 0 may be typed or its own. A shorter ending, or one after digits typed without a point, can be
 * the end of an unknown code. A front 0 the product's own code does not have, or past 12 digits, is typed (a free item)
 * or the scanner's, nothing tells: no scan.
 */
async function findScan(digits: string, cents: boolean): Promise<Hit | null> {
  const lookup = (code: string) => productByBarcode(code, SCAN_LOOKUP_TIMEOUT_MS);
  try {
    for (let i = 0; i <= (cents ? 2 : 0) && digits.length - i >= (i ? 12 : 8); i++) {
      const code = digits.slice(i);
      const product = await lookup(code);
      if (!product) {
        if (i === 0 && code.length >= 12 && code.length <= 14 && gs1Valid(code)) return null;
        continue;
      }
      if (!cents && code[0] === "0" && (code.length > 12 || !holds(product, code, true)))
        return null;
      if (i > 0) {
        if ((await lookup(digits.slice(i + 1)))?.id === product.id) return null;
        if (!holds(product, code) || !gs1Valid(code)) continue;
      }
      return { i, code, product };
    }
  } catch {
    // the typed digits stay
  }
  return null;
}

/** Takes back on the line `key` what differs between `typed` and `before`, where all of it is still there. */
function undo<L extends { key: string }>(typed: L[], before: L[], key?: string): Change<L> {
  const a: any = typed.find((l) => l.key === key);
  const b: any = before.find((l) => l.key === key);
  if (!a || !b) return (lines) => lines;
  const keys = Object.keys({ ...a, ...b }).filter((k) => a[k] !== b[k]);
  const back = Object.fromEntries(keys.map((k) => [k, b[k]]));
  return (lines) =>
    lines.map((l: any) =>
      l.key === key && keys.every((k) => l[k] === a[k]) ? { ...l, ...back } : l,
    );
}

/**
 * Returns the handlers for an element around the boxes and the scan field, and `place`, through which every product
 * reaches the lines: a piece added while a code is typed or looked up is then added to the value before the code too.
 * `rows` are the lines' elements.
 */
export function useScanInNumberField<L extends { key: string }>(
  lines: L[],
  setLines: React.Dispatch<React.SetStateAction<L[]>>,
  add: (code: string, product: any) => void,
  more: {
    rows: React.RefObject<Map<string, HTMLElement>>;
    who?: string;
    off: boolean;
    toScan: () => void;
  },
) {
  const changes = React.useRef<Change<L>[]>([]);
  const latest = React.useRef({ lines, placed: 0, add, ...more });
  latest.current = { lines, placed: changes.current.length, add, ...more };
  const run = React.useRef<Run<L> | null>(null);
  /** Set while the cursor is in the scan field only because of a scan being looked up, not because of a person. */
  const lent = React.useRef<object | null>(null);

  function place(change: Change<L>) {
    changes.current.push(change);
    setLines(change);
  }
  const since = ({ lines, placed }: Moment<L>) =>
    changes.current.slice(placed).reduce((ls, change) => change(ls), lines);

  async function resolve(el: HTMLElement, { digits, before, cents }: Run<L>) {
    const typed = latest.current;
    const key = [...typed.rows.current].find(([, row]) => row.contains(el))?.[0];
    typed.toScan();
    const mine = (lent.current = {});
    const hit = await findScan(digits, cents);
    const still = lent.current === mine;
    if (still) lent.current = null;
    if (!hit || latest.current.off) {
      // no scan: the cursor is nowhere, as after any Enter in a box, and what was typed since goes nowhere
      if (still) latest.current.toScan();
      if (still) (document.activeElement as HTMLElement).blur();
      return;
    }
    // another customer picked meanwhile: the earlier price was not theirs, so the digits stay in sight
    if (latest.current.who === typed.who) place(undo(since(typed), since(before[hit.i]), key));
    latest.current.add(hit.code, hit.product);
  }

  const leave = () => {
    run.current = lent.current = null;
  };
  const box = {
    onBlurCapture: leave,
    onMouseDownCapture: leave,
    onKeyDownCapture(e: React.KeyboardEvent) {
      if (e.key === "Shift" || e.key === "CapsLock") return;
      const el = e.target as HTMLInputElement;
      if (lent.current && e.key === "Enter" && !/^\d{8,}$/.test(el.value)) {
        // typed blind while a number is looked up: it picks nothing from the list
        e.preventDefault();
        e.stopPropagation();
        return more.toScan();
      }
      const last = run.current?.el === el ? run.current : null;
      const box = el.type === "number" || el.getAttribute("inputmode") === "decimal";
      const plain = box && !e.ctrlKey && !e.metaKey && !e.altKey;
      run.current = null;
      if (plain && /^\d$/.test(e.key)) {
        run.current = {
          el,
          digits: (last?.digits ?? "") + e.key,
          before: [...(last?.before ?? []), latest.current],
          cents: !!last?.cents,
        };
      } else if (plain && /^[.,]$/.test(e.key)) {
        run.current = { el, digits: "", before: [], cents: true };
      } else if (plain && e.key === "Enter" && last && last.digits.length >= 8) {
        // off for any of these keys: they stay typed (the keys are kept, or the rest could be another product's code)
        if (more.off || last.before.some((m) => m.off)) return;
        e.preventDefault();
        e.stopPropagation();
        void resolve(el, last);
      }
    },
  };
  return [box, place] as const;
}
