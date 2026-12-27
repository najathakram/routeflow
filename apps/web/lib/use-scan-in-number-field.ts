import * as React from "react";
import { productByBarcode, SCAN_LOOKUP_TIMEOUT_MS } from "./barcode-resolve";

/**
 * W-3205: a wedge scan while the cursor is in a price or count box. The KEYS are read (no clock): digits typed one after
 * the other up to Enter that are, or END in, a product's barcode are a scan (see findScan). At Enter the cursor goes to
 * the scan field, so the next scan lands there. What was typed stays until the answer: on a hit the box gets its earlier
 * value back and the product is added; anything else stays typed. Nothing waits for that answer.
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

/** What tells a scanner's front 0: the length, and a front 0 past 12 digits. */
const shape = (code: string) => (code.length > 12 && code[0] === "0" ? -1 : 1) * code.length;

/**
 * The scan in the digits; null when there is none or a lookup fails. All of them finding a product is a scan; 12 to 14
 * of them with a good check digit and no product are an unknown barcode. Otherwise an ending (8 digits or more) counts
 * only when the product stores that very code, so the server's looser matches never add a product through an unknown
 * code's last digits; and when the next shorter ending is the same product, the zero rule took a typed digit (count 10,
 * then a scan): nothing is read as a scan.
 * A 0 in front of 12 digits or more is typed (a free item) or the scanner's: the shapes of the codes already sent on this
 * page (`seen`) tell, and when they do not fit exactly one ending the digits stay. In front of a full 8-digit barcode it
 * is typed; of any other code, the digits stay. After a decimal point (`cents`) a 0 is always typed.
 */
async function findScan(digits: string, cents: boolean, seen: Set<number>): Promise<Hit | null> {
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
      if (zeros && code.length >= 12 && (i > 0 || shape(code) < 0)) {
        const fits: string[] = [];
        for (let at = digits; at.length >= 12; at = at.slice(1)) {
          if (seen.has(shape(at))) fits.push(at);
          if (at[0] !== "0") break;
        }
        const [at] = fits;
        if (fits.length !== 1 || !holds(product, at)) return null;
        return { i: digits.length - at.length, code: at, product };
      }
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
 * Returns the handlers for an element around the boxes, `add` for the scan field and `place`, through which every product
 * reaches the lines: a piece added while a code is typed or looked up is then added to the value before the code too.
 * `byHand`: a typed code, which tells nothing about the scanner. `rows` are the lines' elements.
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
  const seen = React.useRef(new Set<number>());

  function place(change: Change<L>) {
    changes.current.push(change);
    setLines(change);
  }
  const since = ({ lines, placed }: Moment<L>) =>
    changes.current.slice(placed).reduce((ls, change) => change(ls), lines);

  function addScanned(code: string, product: any, byHand = false) {
    if (!byHand) seen.current.add(shape(code));
    add(code, product); // with the page as it was at the scan, as it always did
  }

  async function resolve(el: HTMLElement, { digits, before, cents }: Run<L>) {
    const typed = latest.current;
    const key = [...typed.rows.current].find(([, row]) => row.contains(el))?.[0];
    typed.toScan();
    const hit = await findScan(digits, cents, seen.current);
    if (!hit || latest.current.off) return;
    // another customer picked meanwhile: the earlier price was not theirs, so the digits stay in sight
    if (latest.current.who === typed.who) place(undo(since(typed), since(before[hit.i]), key));
    seen.current.add(shape(hit.code));
    latest.current.add(hit.code, hit.product);
  }

  const leave = () => {
    run.current = null;
  };
  const box = {
    onBlurCapture: leave,
    onMouseDownCapture: leave,
    onKeyDownCapture(e: React.KeyboardEvent) {
      if (e.key === "Shift" || e.key === "CapsLock") return;
      const el = e.target as HTMLInputElement;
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
  return [box, addScanned, place] as const;
}
