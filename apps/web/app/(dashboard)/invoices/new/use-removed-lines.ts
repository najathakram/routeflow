import * as React from "react";
import { useOptionalToast } from "@routeflow/ui/web";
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

type Page = {
  pricedFor: string;
  paused: boolean;
  toScan: (now?: boolean) => void;
  scanField: () => HTMLElement | null;
};

/**
 * W-3425: a removed line comes back as it was, by Undo, as on an order. Not once `pricedFor` (whose prices the lines
 * carry) changed: an old price must not return. While `paused` (a save, its question or the preview) the message waits.
 */
export function useRemovedLines(
  items: LineItemState[],
  setItems: React.Dispatch<React.SetStateAction<LineItemState[]>>,
  focusLine: (key: string) => void,
  { pricedFor, paused, toScan, scanField }: Page,
) {
  const { toast, dismiss } = useOptionalToast() ?? {};
  const [removed, setRemoved] = React.useState<
    { line: LineItemState; at: number; blank?: LineItemState; tap: boolean }[]
  >([]);
  const last = removed.at(-1);
  /** After a tap on a phone: the cursor in the scan field without the keyboard, which the next tap on the field opens. */
  const quiet = () => {
    leaveField();
    const field = scanField();
    field?.setAttribute("inputmode", "none");
    field?.addEventListener("pointerdown", leaveField, { once: true });
    field?.addEventListener("blur", () => field.removeAttribute("inputmode"), { once: true });
    toScan(true);
  };
  React.useEffect(() => setRemoved((all) => (all.length ? [] : all)), [pricedFor]);
  React.useEffect(() => {
    if (!last || paused || !toast) return;
    const { line, at, blank, tap } = last;
    let shown = true;
    const undo = () => {
      shown = false;
      setRemoved((all) => all.slice(0, -1)); // the one removed before it is offered next
      // not into the line (its product list would cover its price), nor left on the closed message (the next would stay)
      if (tap) quiet();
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
      onDismiss: () => {
        if (!shown) return;
        setRemoved([]);
        // closed by its X, the message leaves the cursor in the list of messages
        if (tap && document.activeElement?.tagName === "OL" && !counterDialogOpen()) quiet();
      },
    });
    return () => {
      shown = false;
      dismiss?.(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- toScan and scanField are new on every render; any will do
  }, [last, paused, toast, dismiss, setItems]);

  return (key: string, press: React.MouseEvent) => {
    const at = items.findIndex((it) => it.key === key);
    const tap = onPhone() && press.detail > 0; // a key gives a click without detail
    if (tap) quiet();
    // PR-10: focus goes to the next line's product, else Add line item (never the body).
    if (!items[at + 1] && !(tap && scanField())) focusAddLineNextFrame();
    else if (!tap) focusLine(items[at + 1].key);
    // only a charge row can remove the last line: the blank row takes its place
    const blank = items.length > 1 ? undefined : createEmptyItem();
    setItems((prev) => (blank ? [blank] : prev.filter((it) => it.key !== key)));
    setRemoved((all) => [...all, { line: items[at], at, blank, tap }]);
  };
}
