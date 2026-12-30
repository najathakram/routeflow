import * as React from "react";
import { flushSync } from "react-dom";
import { askRest, codeLike, createScanRest, type Piece, PRESS_ENTER } from "@/lib/scan-rest";
import { resolveBillScan } from "./bill-scan";
import { land, LINE, type Line, lineOf, type Put, putBack } from "./line-scan";
import type { ProductOption } from "./ProductCombobox";
import type { useBillScans } from "./use-bill-scans";

type Keys = [text: string, at: number, was?: Line]; // `was`: the line before them
/** One field while it is typed in. `after`: its line as the last asked key left it. */
type Field = {
  input: HTMLInputElement;
  line: object;
  rest: ReturnType<typeof createScanRest>;
  after?: Line;
  held: string; // its text before the key
  tail?: string; // a number typed behind the last asked scan; undefined: none, or it can't be told
};
const done = () => "";
const digits = (text: string) => text.replace(/\D/g, "");

/** W-3584: a scan in a line's field counts on the bill. Its text leaves only when the catalog has exactly that code. */
export function useLineScans<Row extends Line>(
  scans: ReturnType<typeof useBillScans>,
  rows: Row[],
  setRows: React.Dispatch<React.SetStateAction<Row[]>>,
  put: Put<Row>,
  busy?: boolean,
) {
  const newest = React.useRef(rows);
  newest.current = rows;
  const live = React.useRef<Field>(undefined);
  const keyed = React.useRef<Keys>(undefined); // the text that comes now was read from this key
  const taken = React.useRef(new WeakMap<object, object>());
  scans.lines.current = {
    now: () => live.current?.rest.now(),
    /** Also waits for the digit after "13.": a number box can't be given that, and the next key would go on at 13. */
    calm: async () => {
      for (let f; (f = live.current); await new Promise((next) => setTimeout(next, 50))) {
        await f.rest.calm();
        if (document.activeElement !== f.input || !/\D$/.test(f.tail ?? "")) return;
      }
    },
  };
  React.useEffect(() => () => live.current?.rest.end(), [scans.formNo]);
  const find = (line: object) => newest.current.find((row) => row[LINE] === line);

  /** Changes the newest lines; with `f` at once, and a scan still out in it then starts from what they are now. */
  function change(next: (rows: Row[]) => Row[], f?: Field) {
    if (!f) return setRows(next);
    flushSync(() => setRows(next));
    f.after = find(f.line);
    for (const p of f.rest.open()) p.was = f.after;
  }
  /** From the scan box. The digits of a scan still out in a Qty are no number to count on. */
  function count(product: ProductOption) {
    const f = live.current;
    const was = f?.rest.open().find((p) => p.by)?.was as Line | undefined;
    change((prev) => put.add(f ? putBack(prev, { ...f, was }) : prev, product), f);
  }
  /** False when it adds nothing. Without `f`: a line's camera. */
  function settle(line: object, was: Line, product: ProductOption, f?: Field, there = true) {
    const name = f?.input.type !== "number";
    const picker = !f || f.input.dataset.enter !== undefined;
    const typed = name ? "" : f!.tail;
    let counts = true;
    change((prev) => {
      const scan = { line, was, after: f?.after, typed, name, picker, there };
      const landed = land(prev, scan, product, put);
      counts = !!landed.rows;
      if (landed.shows) taken.current.set(line, {});
      return landed.rows ?? prev;
    }, f);
    if (f && counts && !f.input.value) f.input.value = ""; // a number box still shows "00-12", which is no value
    if (typed === "" && !name && document.activeElement === f!.input) f!.input.select(); // the next figure goes over it
    return counts;
  }

  /** Asks about the keys of a field. False when they are no scan. */
  function ask(f: Field, run: Piece[], end?: "Enter" | "Tab") {
    const { type, dataset } = f.input;
    const whole = run.reduce((all, p) => all + p.text, "").trim();
    const worth = (code: string) =>
      type === "number"
        ? codeLike(code) && digits(code).length >= 8 // no count or cost has as many
        : codeLike(code) || (end === "Enter" && !!code && code === whole);
    const codes = run.map((p) => p.text).filter(worth);
    if (!codes.length && !worth(whole)) return false;
    const saved = dataset.enter !== undefined; // a saved bill's picker does more on Enter:
    if (end === "Enter" && saved) {
      if (dataset.enter === "picks" && !run.some((p) => codeLike(p.text))) return false; // the listed row
      if (!codeLike(whole) && !(run[0].was as Line).productId) return false; // looks up a short code
    }
    const by = { end: !!end };
    run.forEach((p) => (p.by = by));
    f.after = find(f.line);
    f.tail = "";
    const ours = () => run[0].by === by; // else Enter has asked again
    const lookup = (code: string) => resolveBillScan(code, scans);
    const asked = askRest(run, lookup, scans.timeoutMs, { worth, sure: !!end });
    const found = asked.then((all) => {
      if (!ours() || all.some((a) => a.product)) return { product: all, miss: "" };
      const a = all.find((one) => one.code); // none: typed key by key, and the whole is no code
      const press = a?.why?.(a.code!) === PRESS_ENTER; // a longer saved code starts with it
      if (!a?.failed && !press) run.forEach((p) => (p.why = done));
      // Words and Enter on New bill, or a number typed slowly, are no scan: nothing to say.
      if (a ? !saved && !codeLike(whole) : !end || !codeLike(whole))
        return { product: [], miss: "" };
      return { miss: press ? PRESS_ENTER : (a?.miss ?? `Item not found: ${whole}`) };
    });
    const take = (all: Awaited<typeof asked>) => {
      if (!ours()) return;
      const missing = all.filter((a) => {
        const was = a.of[0].was as Line;
        a.of.forEach((p) => (p.why = done)); // answered, so `change` leaves its `was` alone
        return (
          a.code && !(a.product && settle(f.line, was, a.product, f, f.rest.has(a.of.at(-1)!)))
        );
      });
      return missing.map((a) => a.code).join(", ");
    };
    const quiet = { calm: f.rest.calm, left: () => true, line: true };
    const placed = scans.place(codes.join(", ") || whole, found, take, end ? undefined : quiet);
    // No answer: Enter asks again.
    void placed.then(() => run.forEach((p) => p.by === by && !p.why && (p.by = undefined)));
    return true;
  }

  function fieldOf(target: EventTarget) {
    const input = target as HTMLInputElement;
    const at = input.tagName === "INPUT" && input.closest("[data-line]")?.getAttribute("data-line");
    const row = at ? newest.current[Number(at)] : undefined;
    if (!row || busy) return;
    const line = lineOf(row);
    if (live.current?.input !== input || live.current.line !== line) {
      const f: Field = { input, line, held: "", rest: createScanRest((run) => ask(f, run)) };
      live.current = f;
    }
    return live.current;
  }
  function push(f: Field, [text, at, was]: Keys) {
    if (f.tail !== undefined) f.tail += text.replace(/[^\d.eE+-]/g, ""); // a number box takes no other
    f.rest.push(f.rest.text() + text, at, was);
  }
  /** Text that is not behind what the field held went over it: a new run. A number box has no value at "12.". */
  const typedOver = ({ input: { value }, held }: Field, text: string) =>
    !!value && (!value.startsWith(held) || (value === held && /\w/.test(text)));
  /** An end key, or the field is left: keys that are no code don't wait for the next ones. */
  const endFigure = (f: Field) => f.rest.open().some((p) => p.asked) || f.rest.end();

  return {
    count,
    /** Changes when a scan was taken out of a line's name: the field shows its product again. */
    taken: (row: Row) => taken.current.get(lineOf(row)),
    /** A line's camera: called before the lookup, the answer is given to what it returns. */
    camera(at: number) {
      const was = newest.current[at];
      return (product: ProductOption) => void settle(lineOf(was), was, product);
    },
    /** For the list of lines; each line has its number in `data-line`. */
    props: {
      onKeyDownCapture(e: React.KeyboardEvent) {
        const f = fieldOf(e.target);
        keyed.current = undefined;
        if (!f || e.nativeEvent.isComposing) return;
        if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
          if (!f.input.validity.badInput) f.held = f.input.value;
          return push(f, (keyed.current = [e.key, e.timeStamp, find(f.line)]));
        }
        if (/^(Arrow|Back|Del|Esc|Home|End|Page)/.test(e.key)) {
          f.tail = e.key === "Backspace" && f.tail ? f.tail.slice(0, -1) : undefined;
          return f.rest.end();
        }
        if (e.key !== "Enter" && (e.key !== "Tab" || e.shiftKey)) return;
        const open = f.rest.open();
        const run = open.filter((p) => !p.by?.end);
        const asks = run.length > 0 && ask(f, run, e.key);
        if (!asks) endFigure(f);
        const scan = (p: Piece) => e.key === "Enter" || (asks && codeLike(p.text)); // Tab: keys without a pause
        if (!open.some((p) => p.by?.end && scan(p))) return;
        e.preventDefault(); // the next scan comes here; also a second Enter while the first is looked up
        e.stopPropagation();
      },
      onInputCapture(e: React.FormEvent) {
        const f = fieldOf(e.target);
        // A handheld's whole code, a paste. A phone's keyboard gives the word so far with every key: no scan.
        const { data, isComposing } = e.nativeEvent as InputEvent;
        const key = keyed.current;
        keyed.current = undefined;
        if (!f) return;
        const keys = key ?? (data && !isComposing ? [data, e.timeStamp, find(f.line)] : undefined);
        const over = keys && typedOver(f, keys[0]);
        if (!keys || over) f.rest.end();
        if (over) f.tail &&= "";
        if (keys && (over || !key)) push(f, keys);
        // The box doesn't take a second point, so only the digits tell.
        if (f.tail && !digits(f.input.value).endsWith(digits(f.tail))) f.tail = undefined;
        f.held = f.input.value || f.held;
      },
      onBlurCapture(e: React.FocusEvent) {
        if (e.target !== live.current?.input) return;
        live.current.rest.now();
        endFigure(live.current);
      },
    },
  };
}
