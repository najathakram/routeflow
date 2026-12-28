import * as React from "react";
import { useOptionalToast } from "@routeflow/ui/web";
import { startsScanRun } from "@/lib/scan-run";
import { isTouchFirst } from "@/lib/touch-first";
import { counterDialogOpen } from "../../orders/_components/counter-scan-guard";
import type { LineItemState } from "./_components/use-sale-submit";
import { createEmptyItem } from "./line-item";
import { focusAddLineNextFrame } from "./use-focus-new-line";

/** A keyboard on the screen would cover the message. Samsung phones say they hover, so their size and touch decide. */
const onPhone = () =>
  isTouchFirst() ||
  (navigator.maxTouchPoints > 0 && window.matchMedia("(max-width: 767px)").matches);
const leaveField = () => (document.activeElement as HTMLElement | null)?.blur();

/**
 * W-3425: a removed line comes back as it was, by Undo, as on an order. Not once `pricedFor` (whose prices the lines
 * carry) changed: an old price must not return. While `paused` (a save, its question or the preview) the message waits.
 */
export function useRemovedLines(
  items: LineItemState[],
  setItems: React.Dispatch<React.SetStateAction<LineItemState[]>>,
  focusLine: (key: string) => void,
  {
    pricedFor,
    paused,
    toScan,
  }: { pricedFor: string; paused: boolean; toScan: (now?: boolean) => void },
) {
  const { toast, dismiss } = useOptionalToast() ?? {};
  const [removed, setRemoved] = React.useState<
    { line: LineItemState; at: number; blank?: LineItemState; tap: boolean }[]
  >([]);
  const last = removed.at(-1);
  const bare = React.useRef(false); // a tap on a phone has left no field with the cursor
  React.useEffect(() => {
    // from then on a scan goes to the scan field by itself, as at the till, but not behind a window
    const onKey = (e: KeyboardEvent) =>
      bare.current && !paused && startsScanRun(e) && !counterDialogOpen() && toScan(true);
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });
  React.useEffect(() => setRemoved((all) => (all.length ? [] : all)), [pricedFor]);
  React.useEffect(() => {
    if (!last || paused || !toast) return;
    const { line, at, blank, tap } = last;
    let shown = true;
    const undo = () => {
      shown = false;
      setRemoved((all) => all.slice(0, -1)); // the one removed before it is offered next
      // not into the line (its product list would cover its price), nor left on the closed message (the next would stay)
      if (tap) setTimeout(leaveField);
      else toScan();
      setItems((prev) => {
        const all = prev.filter((it) => it !== blank);
        all.splice(at, 0, line);
        return all;
      });
    };
    const id = toast({
      title: `Removed ${line.description.trim() || "item"}`,
      variant: "info",
      duration: 8000,
      action: { label: "Undo", onClick: undo },
      onDismiss: () => shown && setRemoved([]),
    });
    return () => {
      shown = false;
      dismiss?.(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- toScan is new on every render; any one of them will do
  }, [last, paused, toast, dismiss, setItems]);

  return (key: string, press: React.MouseEvent) => {
    const at = items.findIndex((it) => it.key === key);
    const tap = onPhone() && press.detail > 0; // a key gives a click without detail
    if (tap) leaveField();
    bare.current ||= tap;
    // PR-10: focus goes to the next line's product, else Add line item (never the body).
    if (!items[at + 1]) focusAddLineNextFrame();
    else if (!tap) focusLine(items[at + 1].key);
    // only a charge row can remove the last line: the blank row takes its place
    const blank = items.length > 1 ? undefined : createEmptyItem();
    setItems((prev) => (blank ? [blank] : prev.filter((it) => it.key !== key)));
    setRemoved((all) => [...all, { line: items[at], at, blank, tap }]);
  };
}
