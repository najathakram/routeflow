import * as React from "react";
import { useAfterPress } from "@/lib/hooks/useAfterPress";
import type { LineItemState } from "./_components/use-sale-submit";

// the page's scroll padding keeps it clear of the save bar
const show = (p: HTMLElement | null) => p?.scrollIntoView?.({ block: "nearest" });

/** W-3205: says under a line that a barcode seems to have gone into one of its number boxes. It only watches. */
export function useScanSlip(items: LineItemState[]) {
  const run = React.useRef<{ box?: HTMLInputElement; digits: number }>({ digits: 0 });
  const typed = React.useRef<string>(undefined);
  const was = React.useRef<[LineItemState[], string[]]>([items, []]);
  /** Every line seen, and whether it had the words: a removed one put back is the same object. */
  const seen = React.useRef(new WeakMap<LineItemState, boolean>());
  const [slips, setSlips] = React.useState<string[]>([]);
  const afterPress = useAfterPress();
  React.useEffect(() => {
    const [key, [old, had]] = [typed.current, was.current];
    typed.current = undefined;
    // typing renews its own line's words; any other change of the lines ends all of them
    const own = items.length === old.length && items.every((l, i) => l === old[i] || l.key === key);
    const back = items.filter((l) => !old.includes(l) && seen.current.has(l));
    const now = own || back.length ? had.filter((k) => k !== key) : [];
    now.push(...back.filter((l) => seen.current.get(l)).map((l) => l.key));
    if (key && run.current.digits >= 8) now.push(key);
    items.forEach((l) => seen.current.set(l, now.includes(l.key)));
    was.current = [items, now];
    if (now.length || had.length) afterPress.run(() => setSlips(now)); // the rows below move
  }, [items, afterPress]);
  return {
    // what is put in, not which keys: a scanner may send them at any speed or all at once, with any ending or none
    watch: (key: string) => ({
      onInputCapture: (e: React.FormEvent) => {
        const box = e.target as HTMLInputElement;
        const put = (e.nativeEvent as InputEvent).data ?? "";
        const code = box.matches("[type=number], [inputmode=decimal]") && /^\d+$/.test(put);
        const goesOn = run.current.box === box && box.value !== put; // else a new number over the old one
        run.current = { box, digits: code ? put.length + (goesOn ? run.current.digits : 0) : 0 };
      },
      onChangeCapture: (e: React.FormEvent) =>
        void (typed.current = e.target instanceof HTMLInputElement ? key : undefined),
    }),
    note: (key: string) =>
      slips.includes(key) && (
        <p ref={show} role="alert" className="col-span-full text-xs font-medium text-danger">
          It looks like a barcode was scanned into this line. Check its price and count. To add a
          product, scan it in the scan field.
        </p>
      ),
  };
}
