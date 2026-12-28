import * as React from "react";
import { useOptionalToast } from "@routeflow/ui/web";
import type { LineItemState } from "./_components/use-sale-submit";
import { createEmptyItem } from "./line-item";
import { focusAddLineNextFrame } from "./use-focus-new-line";

/**
 * W-3425: a removed line comes back as it was, by Undo, as on an order. Not once `pricedFor` (whose prices the lines
 * carry) changed: an old price must not return. While `paused` (a save or the preview is up) the message waits.
 */
export function useRemovedLines(
  items: LineItemState[],
  setItems: React.Dispatch<React.SetStateAction<LineItemState[]>>,
  focusLine: (key: string) => void,
  { pricedFor, paused, toScan }: { pricedFor: string; paused: boolean; toScan: () => void },
) {
  const { toast, dismiss } = useOptionalToast() ?? {};
  const [removed, setRemoved] = React.useState<
    { line: LineItemState; at: number; blank?: LineItemState }[]
  >([]);
  const last = removed.at(-1);
  React.useEffect(() => setRemoved((all) => (all.length ? [] : all)), [pricedFor]);
  React.useEffect(() => {
    if (!last || paused || !toast) return;
    const { line, at, blank } = last;
    let shown = true;
    const undo = () => {
      shown = false;
      setRemoved((all) => all.slice(0, -1)); // the one removed before it is offered next
      toScan(); // not into the line: its product list would open over the count and the price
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

  return (key: string) => {
    const at = items.findIndex((it) => it.key === key);
    // PR-10: focus goes to the next line's product, else Add line item (never the body).
    if (items[at + 1]) focusLine(items[at + 1].key);
    else focusAddLineNextFrame();
    // only a charge row can remove the last line: the blank row takes its place
    const blank = items.length > 1 ? undefined : createEmptyItem();
    setItems((prev) => (blank ? [blank] : prev.filter((it) => it.key !== key)));
    setRemoved((all) => [...all, { line: items[at], at, blank }]);
  };
}
