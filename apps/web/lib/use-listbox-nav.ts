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

/** `ref` of a list in the flow: on opening, its field goes to the top of the scroll part, then its first row wholly in view. */
export const revealOpenedList = (list: HTMLElement | null) => {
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
    // Keyed on the result COUNT, not the array identity: callers re-derive `items` every render, and
    // an identity key would drop the highlight on each one.
  }, [resetKey, open, initial, items.length]);

  const optionId = (i: number) => `${idPrefix}-opt-${i}`;
  const listId = `${idPrefix}-list`;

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

  return { highlight, setHighlight, onKeyDown, inputProps, optionId, listId };
}
