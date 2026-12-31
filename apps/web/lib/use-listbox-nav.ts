import * as React from "react";
import { flushSync } from "react-dom";

/**
 * Keyboard navigation for a combobox-style search + results list (ArrowUp/ArrowDown move the
 * highlight, Enter picks it, Escape closes). One implementation shared by the Create Order
 * customer/product searches and `SearchableProductPicker`.
 *
 * Scanner safety (PKG-4 guard): the highlight moves ONLY on an Arrow key. Typing or a refreshed
 * result list resets it to `initial` (-1 by default = nothing highlighted), so a wedge scan + Enter
 * keeps taking the caller's own Enter path and never silently picks a row.
 */
export interface UseListboxNavOptions<T> {
  items: readonly T[];
  /** Whether the results list is showing. A closed list ignores Arrow/Enter (returns false). */
  open: boolean;
  onPick: (item: T) => void;
  onClose?: () => void;
  /** Changing this (or the number of `items`) resets the highlight; pass the search text. */
  resetKey?: unknown;
  /** Highlight a fresh list starts at: -1 (default) = none, 0 = first row. */
  initial?: number;
  idPrefix: string;
}

/**
 * Did the last mouse event really move the mouse? A row that arrives under a still mouse gets a mouseenter, and after a
 * scroll WebKit sends a mousemove too, with movementX and movementY 0 (as for a real move): only the place tells.
 * `wheeled`: the wheel was the last thing used, so the row it brings under the mouse is meant (Chromium: mouseenter only).
 */
let mouseAt = "";
let mouseMoved = false;
let wheeled = false;
if (typeof document !== "undefined") {
  const track = (e: MouseEvent) => {
    const at = `${e.clientX},${e.clientY}`;
    mouseMoved = !!mouseAt && at !== mouseAt;
    mouseAt = at;
    if (mouseMoved) wheeled = false;
  };
  document.addEventListener("mousemove", track, true);
  for (const type of ["wheel", "keydown", "mousedown"]) {
    const note = () => void (wheeled = type === "wheel");
    document.addEventListener(type, note, { capture: true, passive: true });
  }
}

/**
 * `ref` of a list in the flow: if its first row opens out of view (or behind a phone keyboard), its field goes to the top
 * of the scroll part, then the row wholly in view.
 */
export const revealOpenedList = (list: HTMLElement | null) => {
  const row = list?.firstElementChild?.getBoundingClientRect();
  const view = list?.closest(".overflow-y-auto")?.getBoundingClientRect();
  const bottom = Math.min(view?.bottom ?? 0, window.visualViewport?.height ?? Infinity);
  if (row && view && row.top >= view.top && row.bottom <= bottom) return;
  list?.parentElement?.scrollIntoView?.({ block: "start" });
  list?.firstElementChild?.scrollIntoView?.({ block: "nearest" });
};

export function useListboxNav<T>({
  items,
  open,
  onPick,
  onClose,
  resetKey,
  initial = -1,
  idPrefix,
}: UseListboxNavOptions<T>) {
  const [highlight, setHighlight] = React.useState(initial);

  React.useEffect(() => {
    setHighlight(initial);
    wheeled = false; // turned before these results were there
    // Keyed on the result COUNT, not the array identity: callers re-derive `items` every render, and
    // an identity key would drop the highlight on each one.
  }, [resetKey, open, initial, items.length]);

  const optionId = (i: number) => `${idPrefix}-opt-${i}`;
  const listId = `${idPrefix}-list`;

  /** Spread on a row: the mouse marks it by a real move or the wheel, so Enter never takes a row that slid under it. */
  const rowMouse = (i: number) => ({
    onMouseMove: () => void ((mouseMoved || wheeled) && setHighlight(i)),
    onMouseEnter: () => void (wheeled && setHighlight(i)),
  });

  /** An arrow key's move: the row it marks is scrolled into view. A hover or new results never scroll. */
  const move = (to: (h: number) => number) => {
    flushSync(() => setHighlight(to));
    const marked = document.getElementById(listId)?.querySelector('[aria-selected="true"]');
    marked?.scrollIntoView?.({ block: "nearest" });
  };

  /** Returns true when the key was consumed (the caller then skips its own handling). */
  const onKeyDown = (e: React.KeyboardEvent): boolean => {
    // Escape is let through a prevented event: a window around the list marks Escape handled so an enclosing dialog does not
    // dismiss, and the list must still close (SA-1066 FL1).
    if ((e.defaultPrevented && e.key !== "Escape") || !open) return false;
    // IME composition (isComposing / legacy keyCode 229): the keys belong to the IME, not the list.
    if (e.nativeEvent?.isComposing || e.keyCode === 229) return false;
    if (e.key === "ArrowDown" && items.length > 0) {
      e.preventDefault();
      move((h) => Math.min(h + 1, items.length - 1));
      return true;
    }
    if (e.key === "ArrowUp" && items.length > 0) {
      e.preventDefault();
      move((h) => Math.max(h - 1, initial < 0 ? 0 : initial));
      return true;
    }
    if (e.key === "Enter" && highlight >= 0 && items[highlight] !== undefined) {
      e.preventDefault();
      e.stopPropagation();
      onPick(items[highlight]);
      return true;
    }
    if (e.key === "Escape" && onClose) {
      onClose(); // no preventDefault: an enclosing dialog's own Escape handling is the caller's call
      return true;
    }
    return false;
  };

  /** Spread on the search <input>. */
  const inputProps = {
    role: "combobox" as const,
    "aria-expanded": open,
    // Only while the list exists: a closed combobox must not point at a listbox that is not in the DOM.
    "aria-controls": open ? listId : undefined,
    "aria-autocomplete": "list" as const,
    "aria-activedescendant": open && highlight >= 0 ? optionId(highlight) : undefined,
  };

  return { highlight, setHighlight, rowMouse, onKeyDown, inputProps, optionId, listId };
}
