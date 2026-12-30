import * as React from "react";
import { flushSync } from "react-dom";
import { useToast } from "@routeflow/ui/web";
import { SCAN_STALL_MAX_MS } from "@/components/BarcodeScannerButton";
import { PIECE_GAP_MS, REST_MS } from "@/lib/scan-rest";
import { restoreValue } from "@/lib/use-grid-nav";
import { resolveBillScan } from "./bill-scan";
import type { ProductOption } from "./ProductCombobox";
import type { useBillScans } from "./use-bill-scans";

const BROKEN_MS = 2000; // a longer stop inside a code looks exactly like typing
const QUICK_MS = 50; // nobody types six keys in a row this fast
/** Goes along with a line's every change, so a late answer finds its line, or finds it gone. */
const LINE = Symbol("line");
/** `taken`: new with each scan taken out of the line; `waits`: it had no product and its scan has no answer yet. */
type Mark = { taken?: object; waits?: boolean };
type Line = { productId: string; description: string; qty: string; [LINE]?: Mark };
export const lineOf = (row: Line): Mark => (row[LINE] ??= {});
const digits = (text: string) => text.replace(/\D/g, "").length;
const rowAt = (el?: Element) => Number(el?.closest("[data-line]")?.getAttribute("data-line") ?? -1);
/** Keys less than 0.1 s apart. `was`: the line before the first one; `behind`: a scan came just before; `after`: digits. */
type Piece<Row> = { text: string; was: Row; quick: boolean; behind: boolean; after: boolean };
const textOf = (run: Array<{ text: string }>) => run.map((p) => p.text).join("");

/**
 * W-3584: a scan in a line's field counts on the bill. When its keys end, the line goes back once to what it was
 * before the first of them; the lookup then changes the bill only, never what somebody types.
 */
export function useLineScans<Row extends Line>(
  scans: ReturnType<typeof useBillScans>,
  rows: Row[],
  setRows: React.Dispatch<React.SetStateAction<Row[]>>,
  add: (rows: Row[], product: ProductOption, inLine?: boolean) => Row[], // one more on the bill
  fill: (row: Row, product: ProductOption) => Row, // the product on a line that has none
  busy?: boolean,
) {
  const { toast } = useToast();
  const newest = React.useRef(rows);
  newest.current = rows;
  /** The open keys and their timer; `end`: the last key of the last scan; `keyed`: this text was read from its key. */
  const live = React.useRef<{
    el?: HTMLInputElement;
    pieces: Array<Piece<Row>>;
    timer?: ReturnType<typeof setTimeout>;
    last: number;
    end: number;
    keyed?: boolean;
    typed?: boolean; // somebody changed the field since it was entered or highlighted
    broken?: { said?: boolean; long?: boolean }; // a part of a scan may stand in the field; false: more of it may come
    tabbed: number; // a Tab went on from a field that was just named
  }>({ pieces: [], last: -Infinity, end: -Infinity, tabbed: -Infinity }).current;
  const clear = () => {
    live.timer = void clearTimeout(live.timer);
    live.pieces = [];
  };
  const highlight = (el: HTMLInputElement) => void (el.select(), (live.typed = false));

  function key(el: HTMLInputElement, text: string, at: number) {
    const gap = at - live.last;
    if (gap > BROKEN_MS)
      live.broken = undefined; // a person's key
    else if (live.broken?.said && !live.typed) live.broken = { said: false }; // over a named figure
    if (live.el !== el || gap > SCAN_STALL_MAX_MS) clear();
    live.el = el;
    const whole = digits(textOf(live.pieces.slice(-1))) >= 8;
    if (live.timer && gap > (whole ? PIECE_GAP_MS : REST_MS)) settle();
    if (!live.pieces.length || gap > PIECE_GAP_MS) {
      const was = newest.current[rowAt(el)];
      const behind = at - live.end <= REST_MS;
      const after = !!live.typed && !!el.value && live.last !== live.end && gap <= BROKEN_MS;
      live.pieces.push({ text: "", was, quick: true, behind, after });
    } else if (gap > QUICK_MS) live.pieces.at(-1)!.quick = false;
    live.pieces.at(-1)!.text += text;
    live.last = at;
    clearTimeout(live.timer);
    live.timer = setTimeout(settle, REST_MS);
  }

  /** What came after a broken scan stands in the field: that is said, so nobody saves it unseen. */
  function check(el: HTMLInputElement) {
    const nth = [...el.closest("[data-line]")!.querySelectorAll("[type=number]")].indexOf(el);
    const field = ["the product", "Qty", "Pcs/case", "Unit Cost"][nth + 1];
    const title = `A scan may have come in two parts. Check ${field} on line ${rowAt(el) + 1}.`;
    toast({ title, description: "Then press Enter or save again.", variant: "error" });
    return true;
  }

  /** The keys have ended. A scan leaves the field now, once. False: plain typing, it stands as it is. */
  function settle(endAt = Infinity) {
    live.timer = void clearTimeout(live.timer);
    const [el, pieces] = [live.el!, [...live.pieces]];
    const isScan = ({ text, quick, behind }: Piece<Row>) => {
      const ended = !codes.length && endAt - live.last <= PIECE_GAP_MS;
      if (digits(text) >= 8 || (behind && text.length > 1)) return !/\s/.test(text);
      if (!/^(?=.*\d)[^\s.]{4,}$/.test(text)) return false; // a figure with a point is a person's
      return text.length < 6 ? quick && ended : quick || ended;
    };
    /** The last pieces of one kind, when they are a code together. */
    const run = (kind: RegExp) => {
      const same = pieces.slice(pieces.findLastIndex((p) => !kind.test(p.text)) + 1);
      return digits(textOf(same)) >= 8 ? same : undefined;
    };
    const codes: string[] = [];
    let [was, after]: [Row?, boolean?] = [];
    // From the last one back: a person's keys may stand before a scan.
    while (pieces.length) {
      const one = isScan(pieces.at(-1)!) ? pieces.slice(-1) : undefined;
      // A code, also one cut by a pause; or in a figure's field one of a slow scanner.
      const code = run(/^[^\s.]{2,}$/) ?? one ?? (el.type === "number" && run(/^\d{1,3}$/));
      if (!code) break;
      codes.unshift(textOf(code));
      ({ was, after } = code[0]);
      pieces.splice(-code.length);
    }
    const row = newest.current[rowAt(el)];
    if (!was && pieces.length && /\d{8}$/.test(el.value) && !live.broken?.long)
      live.broken = { said: false, long: true };
    if (pieces.length && live.broken?.said === false) live.broken.said = check(el);
    if (!was || !row) return false;
    clear();
    live.end = live.last;
    const broken = (live.broken = endAt === Infinity ? { said: false } : after ? {} : undefined);
    const [line, shown] = [lineOf(row), el.value];
    if (!shown) el.value = ""; // "00-12" is no value, but a number box still shows it
    line.taken = {};
    line.waits ||= !was.productId && !was.description;
    const back = { ...was, [LINE]: line };
    flushSync(() => setRows((prev) => prev.map((r) => (r[LINE] === line ? back : r))));
    if (el.type === "number" && document.activeElement === el) highlight(el);
    const here = () => newest.current[rowAt(el)]?.[LINE] === line;
    const onClick = () => {
      if (!here()) return; // the line is gone
      el.focus();
      restoreValue(el, shown);
    };
    const found = (product: ProductOption) => {
      if (!codes[1] && live.broken === broken && !broken?.said) live.broken = undefined; // it was whole
      count(product, line);
    };
    // Digits typed just before a code that isn't found may be its first part.
    const missed = (no?: object) => void (no && after && !broken?.said && here() && check(el));
    const action = shown ? { label: "Put it back", onClick } : undefined;
    for (const code of codes)
      void scans.place(code, resolveBillScan(code, scans), found, undefined, action).then(missed);
    return true;
  }

  /** One more on the bill. `line`: where it was scanned; without a product and a text it takes the scan. */
  function count(product: ProductOption, line?: Mark) {
    const el = document.activeElement as HTMLInputElement;
    const [at, value] = [rowAt(el), el.value];
    if (at < 0 && !line) return setRows((prev) => add(prev, product)); // the scan box
    const isQty = at >= 0 && el === el.closest("[data-line]")!.querySelector("[type=number]");
    const half = at >= 0 && el.validity.badInput; // "-" or ".": a figure is being typed
    const mine = (r: Row) => !!line && r[LINE] === line;
    const picked = line?.waits && newest.current.find(mine)?.productId === product.id;
    if (line) line.waits = false;
    if (picked) return; // by hand, before the answer
    let was: Row | undefined;
    const next = (prev: Row[]) => {
      const typed = (was = prev[at]);
      const empty = prev.find((r) => mine(r) && !r.productId && !r.description);
      if (empty && !(empty === typed && (half || (el.type === "text" && value))))
        return prev.map((r) => (r === empty ? fill(r, product) : r));
      const all = add(prev, product, !!line);
      const counts = isQty && live.typed && all[at].qty !== typed.qty;
      if (!counts && !(half && !typed.productId)) return all;
      // The line somebody types in stays as it is: the product goes beside it.
      const other = prev.map((r) => (r === typed ? { ...r, productId: "", description: "-" } : r));
      return add(other, product, true).map((r, i) => (i === at ? typed : r));
    };
    flushSync(() => setRows(next));
    if (at < 0 || !was) return;
    // A scan cut by a pause is coming in there: the line it goes back to has this product too.
    const { productId, qty } = newest.current[at];
    for (const p of live.pieces)
      if (productId !== was.productId) p.was = fill(p.was, product);
      else if (!isQty) p.was = { ...p.was, qty };
    if (el.type === "number" && el.value !== value) highlight(el);
  }

  scans.lines.current = {
    now: () => void settle(),
    calm: async () => {
      while (live.timer) await new Promise((next) => setTimeout(next, 50));
    },
  };
  React.useEffect(() => clear, [scans.formNo]); // eslint-disable-line react-hooks/exhaustive-deps

  const fieldOf = ({ target }: React.SyntheticEvent) =>
    target instanceof HTMLInputElement && rowAt(target) >= 0 && !busy ? target : undefined;
  const leave = () => (settle(), clear(), (live.broken = undefined));

  return {
    count,
    taken: (row: Row) => lineOf(row).taken, // new: the name shows its product again
    /** For the list of lines; each has its number in `data-line`. */
    props: {
      onKeyDownCapture(e: React.KeyboardEvent) {
        const el = fieldOf(e);
        const isText = (live.keyed = e.key.length === 1);
        const held = e.key === "Enter" && e.timeStamp - live.tabbed < SCAN_STALL_MAX_MS;
        live.tabbed = -Infinity;
        if (held) return void (e.preventDefault(), e.stopPropagation()); // the scanner's own Enter, once
        if (!el || e.nativeEvent.isComposing) return;
        const edits = /^(Arrow|Back|Del|Esc|Home|End|Page)/.test(e.key);
        if (e.repeat || edits || ((e.ctrlKey || e.metaKey) && isText))
          return (clear(), (live.broken = undefined));
        // Chrome empties a highlighted number box at a letter.
        if (isText && el.type === "number" && /[^\d.,eE+-]/.test(e.key)) e.preventDefault();
        if (isText) return key(el, e.key, e.timeStamp);
        if (e.key !== "Enter" && (e.key !== "Tab" || e.shiftKey)) return;
        const after = live.el === el && live.last === live.end ? e.timeStamp - live.end : Infinity;
        const again = e.key === "Enter" && after < SCAN_STALL_MAX_MS; // a scan's late or second Enter
        const asked = live.broken?.said;
        if (!settle(e.timeStamp) && !again) {
          clear();
          if (e.key === "Tab" && live.broken?.said) live.tabbed = e.timeStamp;
          if (e.key === "Tab" || !live.broken) return;
          if (asked || !live.broken.said) check(el); // a broken scan's Enter sends nothing, nor does a second one right behind it
          live.last = live.end = e.timeStamp;
          highlight(el);
          live.broken = undefined;
        }
        e.preventDefault(); // the next scan comes here
        e.stopPropagation();
      },
      onInputCapture(e: React.FormEvent) {
        const el = fieldOf(e);
        const { data, inputType, isComposing } = e.nativeEvent as InputEvent;
        live.typed = true;
        if (!el || live.keyed) return void (live.keyed = false);
        if (inputType === "insertText" && data && !isComposing) key(el, data, e.timeStamp);
        else clear(); // a paste, a phone's delete, the arrows of the box: no scan
      },
      onMouseDownCapture: leave,
      onBlurCapture: leave,
      onFocusCapture: () => void (live.typed = false),
    },
  };
}
