import * as React from "react";
import { flushSync } from "react-dom";
import { useToast } from "@routeflow/ui/web";
import { SCAN_STALL_MAX_MS } from "@/components/BarcodeScannerButton";
import { useCostDisplay } from "@/components/cost/CostDisplay";
import { PIECE_GAP_MS, REST_MS } from "@/lib/scan-rest";
import { restoreValue } from "@/lib/use-grid-nav";
import { resolveBillScan } from "./bill-scan";
import type { ProductOption } from "./ProductCombobox";
import type { useBillScans } from "./use-bill-scans";

const QUICK_MS = 50; // nobody types six keys in a row this fast
/** Goes along with a line's every change, so a late answer finds its line, or finds it gone. */
const LINE = Symbol("line");
/** `taken`: new with each scan taken out; `waits`: scans out since it had no product; `more`: scans counted on it. */
/** `by`: the inputs of a person in it; `settle` takes those of a scan back. */
type Mark = { taken?: object; waits?: Set<object>; more: number; by: number };
type Line = {
  productId: string;
  description: string;
  qty: string;
  unitCost: string;
  packSize?: string | number | null;
  [LINE]?: Mark;
};
export const lineOf = (row: Line): Mark => (row[LINE] ??= { more: 0, by: 0 });
const FIELDS = { qty: "Qty", packSize: "Pcs/case", unitCost: "Cost", description: "Description" };
const digits = (text: string) => text.replace(/\D/g, "").length;
const rowAt = (el?: Element) => Number(el?.closest("[data-line]")?.getAttribute("data-line") ?? -1);
/** Keys less than 0.1 s apart. `was`: the line before the first one; ms before it: `gap` since a key, `since` a scan. */
type Piece<R> = { text: string; was: R; quick: boolean } & Record<"gap" | "since" | "by", number>;
const textOf = (run: Array<{ text: string }>) => run.map((p) => p.text).join("");
/** A barcode whose last digit fits the others (GS1). */
const gtin = (code: string) =>
  /^(\d{8}|\d{12,14})$/.test(code) &&
  [...code].reverse().reduce((sum, d, i) => sum + Number(d) * (i % 2 ? 3 : 1), 0) % 10 === 0;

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
  isLast: (row: Row) => boolean = () => false, // its cost box shows a last price, not the row's own cost
) {
  const { toast } = useToast();
  const costs = useCostDisplay();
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
  }>({ pieces: [], last: -Infinity, end: -Infinity }).current;
  const clear = () => {
    live.timer = void clearTimeout(live.timer);
    live.pieces = [];
  };
  const highlight = (el: HTMLInputElement) => void (el.select(), (live.typed = false));

  function key(el: HTMLInputElement, text: string, at: number) {
    const gap = at - live.last;
    if (live.el !== el || gap > SCAN_STALL_MAX_MS) clear();
    live.el = el;
    const whole = digits(textOf(live.pieces.slice(-1))) >= 8;
    if (live.timer && gap > (whole ? PIECE_GAP_MS : REST_MS)) settle();
    if (!live.pieces.length || gap > PIECE_GAP_MS) {
      const was = newest.current[rowAt(el)];
      const { by } = lineOf(was);
      live.pieces.push({ text: "", was, quick: true, gap, since: at - live.end, by });
    } else if (gap > QUICK_MS) live.pieces.at(-1)!.quick = false;
    live.pieces.at(-1)!.text += text;
    live.last = at;
    clearTimeout(live.timer);
    live.timer = setTimeout(settle, REST_MS);
  }

  /** The keys have ended. A scan leaves the field now, once. False: plain typing, it stands as it is. */
  function settle(endAt = Infinity) {
    const resting = live.timer; // not looked at yet
    live.timer = void clearTimeout(live.timer);
    const [el, pieces] = [live.el!, [...live.pieces]];
    const isScan = ({ text, quick, since }: Piece<Row>) => {
      const ended = !codes.length && endAt - live.last <= PIECE_GAP_MS;
      if (digits(text) >= 8 || (since <= REST_MS && text.length > 1)) return !/\s/.test(text);
      if (!/^(?=.*\d)[^\s.]{4,}$/.test(text)) return false; // a figure with a point is a person's
      return text.length < 6 ? quick && ended : quick || ended;
    };
    /** The last pieces of one kind, when they are a code together. */
    const run = (kind: RegExp) => {
      const same = pieces.slice(pieces.findLastIndex((p) => !kind.test(p.text)) + 1);
      // A figure, in one group of digits or more, a rest, then a whole code: the figure is a person's.
      const from = (i: number) => textOf(same.slice(i));
      const mayBegin = (p: Piece<Row>) => p.quick || p.text.length > 4; // a few slow digits don't begin a code
      let at = same.findLastIndex(
        (p, i) => i && p.gap > REST_MS && mayBegin(p) && digits(from(i)) >= 12,
      );
      if (same[at - 1]?.quick && gtin(from(at - 1)) && !gtin(from(at))) at--; // one real barcode, cut by a stop
      const figure = same.slice(0, Math.max(at, 0));
      if (figure[0]?.since > SCAN_STALL_MAX_MS && /^[1-9]/.test(figure[0].text))
        if (figure.every((p) => /^\d{1,4}$/.test(p.text))) return same.slice(at);
      // Slow keys before a scan are a person's figure and stay: the scan is quicker, or a whole code by itself.
      const slow = same.slice(0, -1).findLastIndex((p) => !p.quick || p.text.length < 2);
      const scan = same.slice(slow + 1);
      if (digits(textOf(scan)) >= (same.at(-1)?.quick ? 8 : 12)) return scan;
      return digits(textOf(same)) >= 8 ? same : undefined;
    };
    const codes: string[] = [];
    let was: Row | undefined;
    let [stop, by] = [0, 0]; // before the first key of the scan
    // From the last one back: a person's keys may stand before a scan.
    while (pieces.length) {
      const one = isScan(pieces.at(-1)!) ? pieces.slice(-1) : undefined;
      // A code, also one cut by a pause; or in a figure's field one of a slow scanner.
      const code = run(/^[^\s.]{2,}$/) ?? one ?? (el.type === "number" && run(/^\d{1,3}$/));
      if (!code) break;
      codes.unshift(textOf(code));
      ({ was, by, gap: stop } = code[0]);
      pieces.splice(-code.length);
    }
    const row = newest.current[rowAt(el)];
    if (!was && resting && el.type === "number" && /\d{8}/.test(el.value))
      toast({
        title: `Check line ${rowAt(el) + 1}: ${el.value} looks like a barcode.`,
        variant: "error",
      });
    if (!was || !row) return false;
    // The digits since the last rest that no code took: a person's figure, or the start of this code. No key tells.
    const rest = pieces.findLastIndex((p) => p.gap > REST_MS);
    const start = pieces.slice(Math.max(rest, 0));
    const left = textOf(start);
    const zeros = /^00?$/.test(left);
    const whole = left.slice(codes[0].length - 14) + codes[0];
    // Not 100 before a whole barcode: no code is that long, and "00" of it is no start.
    const doubt = left && (zeros || whole[0] !== "0") && (gtin(whole) || !gtin(codes[0]));
    let other = start[0]?.was; // the line without them
    // They stay. Only after a short stop, with nothing else typed, does the start of a real barcode go with it:
    // zeros now, a digit when the lookup knows the code only with it.
    const goes = doubt && stop <= REST_MS && rest <= 0 && gtin(whole) && (zeros || left.length < 2);
    if (goes && zeros) [was, other, codes[0]] = [other, was, whole];
    clear();
    live.end = live.last;
    const [line, shown] = [lineOf(row), el.value];
    line.by = by = goes ? start[0].by : by; // the scan's own start is no person's either
    if (!shown) el.value = ""; // "00-12" is no value, but a number box still shows it
    const put = (to: Row) => {
      line.taken = {};
      flushSync(() => setRows((prev) => prev.map((r) => (r[LINE] === line ? to : r))));
      if (el.type === "number" && document.activeElement === el) highlight(el);
    };
    const back = { ...was, [LINE]: line };
    put(back);
    const changed = Object.entries(row).filter(([k, v]) => v !== was[k as keyof Row]);
    const onClick = () => {
      if (newest.current[rowAt(el)]?.[LINE] === line) return (el.focus(), restoreValue(el, shown));
      // The field has closed (a hidden cost), or the line has moved.
      const typed = Object.fromEntries(changed);
      setRows((prev) => prev.map((r) => (r[LINE] === line ? { ...r, ...typed } : r)));
    };
    const action = shown ? { label: "Put it back", onClick } : undefined;
    // Either way a word: always for zeros that change the figure, for other digits when the whole is a product.
    const key = (Object.keys(FIELDS) as Array<keyof typeof FIELDS>).find(
      (k) =>
        other &&
        was[k] !== other[k] &&
        (!was[k] || !other[k] || Number(was[k]) !== Number(other[k])), // blank is no 0
    );
    const say = (old = other!) => {
      const at = newest.current.findIndex((r) => r[LINE] === line); // its number and figure as they are now
      const now = newest.current[at];
      const figures = key && `is ${now?.[key] || "empty"}, it was ${old[key] || "empty"}`;
      const last = now && (isLast(now) || isLast(old));
      const hidden = key === "unitCost" && (!costs.shown || last);
      const description = key && `${FIELDS[key]} ${hidden ? "has changed" : figures}.`;
      const title = `Check line ${at + 1}: ${whole} may be one code.`;
      if (now && (!key || now[key] !== old[key])) toast({ title, description, variant: "warning" });
    };
    if (doubt && zeros && key) say();
    const all = doubt && !zeros && resolveBillScan(whole, scans);
    const had = line.more;
    let note: (() => Row) | undefined; // what the line was, asked once the scan has counted
    const first = resolveBillScan(codes[0], scans).then(async (own) => {
      const found = all && (await all);
      if (!found || (!found.product && (own.product || !goes))) return own;
      const go = goes && found.product && own.matches; // not on file by itself
      if (go) await scans.lines.current?.calm();
      const plus = (r: Row, n = line.more - had) => ({ ...r, qty: n ? `${+r.qty + n}` : r.qty });
      const now = go && line.by === by && newest.current.find((r) => r[LINE] === line);
      const same = now && Object.entries(now).every(([k, v]) => v === plus(back)[k as keyof Row]);
      if (same) put({ ...plus(other!), [LINE]: line }); // nobody has changed the line since
      note = () => (same ? back : plus(other!));
      return go ? found : own;
    });
    for (const [i, code] of codes.entries()) {
      const scan = {};
      if (!was.productId && !was.description) (line.waits ??= new Set()).add(scan);
      const found = (product: ProductOption) => count(product, line, scan);
      void scans
        .place(code, i ? resolveBillScan(code, scans) : first, found, undefined, action)
        .then(() => (line.waits?.delete(scan), !i && note && say(note()))); // answered, found or not
    }
    return true;
  }

  /** One more on the bill. `line`: where it was scanned; without a product and a text it takes the scan. */
  function count(product: ProductOption, line?: Mark, scan?: object) {
    const el = document.activeElement as HTMLInputElement;
    const [at, value] = [rowAt(el), el.value];
    if (at < 0 && !line) return setRows((prev) => add(prev, product)); // the scan box
    const isQty = at >= 0 && el === el.closest("[data-line]")!.querySelector("[type=number]");
    const half = at >= 0 && el.validity.badInput; // "-" or ".": a figure is being typed
    const mine = (r: Row) => !!line && r[LINE] === line;
    const has = () => newest.current.find(mine)?.productId === product.id;
    const had = has();
    if (had && scan && line?.waits?.has(scan)) return line.waits.clear(); // picked by hand, before the answer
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
    const before = newest.current;
    flushSync(() => setRows(next));
    for (const { [LINE]: m, qty } of newest.current)
      if (m && before.some((r) => r[LINE] === m && r.qty !== qty)) m.more++;
    if (!had && has()) line!.waits?.clear(); // the line took this scan: the next one counts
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
  const leave = () => (settle(), clear());

  return {
    count,
    taken: (row: Row) => lineOf(row).taken, // new: the name shows its product again
    /** For the list of lines; each has its number in `data-line`. */
    props: {
      onKeyDownCapture(e: React.KeyboardEvent) {
        const el = fieldOf(e);
        const isText = (live.keyed = e.key.length === 1);
        if (!el || e.nativeEvent.isComposing) return;
        const edits = /^(Arrow|Back|Del|Esc|Home|End|Page)/.test(e.key);
        if (e.repeat || edits || ((e.ctrlKey || e.metaKey) && isText)) return clear();
        // Chrome empties a highlighted number box at a letter.
        if (isText && el.type === "number" && /[^\d.,eE+-]/.test(e.key)) e.preventDefault();
        if (isText) return key(el, e.key, e.timeStamp);
        if (e.key !== "Enter" && (e.key !== "Tab" || e.shiftKey)) return;
        const after = live.el === el && live.last === live.end ? e.timeStamp - live.end : Infinity;
        const again = e.key === "Enter" && after < SCAN_STALL_MAX_MS; // a scan's late or second Enter
        if (!settle(e.timeStamp) && !again) return clear();
        e.preventDefault(); // the next scan comes here
        e.stopPropagation();
      },
      onInputCapture(e: React.FormEvent) {
        const el = fieldOf(e);
        const { data, inputType, isComposing } = e.nativeEvent as InputEvent;
        live.typed = true;
        if (!el) return void (live.keyed = false);
        const typed = inputType === "insertText" && data && !isComposing;
        if (!live.keyed && typed) key(el, data, e.timeStamp);
        else if (!live.keyed) clear(); // a paste, a phone's delete, the arrows of the box: no scan
        live.keyed = false;
        lineOf(newest.current[rowAt(el)]).by++;
      },
      onMouseDownCapture: leave,
      onBlurCapture: leave,
      onFocusCapture: () => void (live.typed = false),
    },
  };
}
