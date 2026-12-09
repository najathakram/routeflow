import * as React from "react";

export const QTY_NEGATIVE_NOTE =
  "Quantity can't be negative. Press Backspace to change it. To take items back, use a return or credit note.";

// One short line on the page; the rest is the tooltip and the screen-reader text (the Qty column is narrow).
const QTY_NEGATIVE_NOTE_SHORT = "Quantity can't be negative.";
const QTY_NEGATIVE_NOTE_REST = QTY_NEGATIVE_NOTE.slice(QTY_NEGATIVE_NOTE_SHORT.length + 1);

/**
 * W-1870 F16: typing "-" in a line's quantity never lands, and neither does the number typed after it (so "-3"
 * can not become 3): the field holds still (`locked`) until a key that is not a digit (Backspace, Escape, Tab) or a blur
 * is pressed or the field loses focus, and the line says why. `guard(key)` is the field's `onKeyDown`, `note(key)` the per-line note.
 */
export function useQtySignNote() {
  const [flagged, setFlagged] = React.useState<ReadonlySet<string>>(new Set());
  const set = (key: string, on: boolean) =>
    setFlagged((prev) => {
      if (prev.has(key) === on) return prev;
      const next = new Set(prev);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  return {
    guard: (key: string) => (e: React.KeyboardEvent) => {
      if (e.key === "-") {
        e.preventDefault();
        set(key, true);
      } else if (!/^[0-9.]$/.test(e.key) && e.key !== "Shift") set(key, false);
    },
    locked: (key: string) => flagged.has(key),
    release: (key: string) => set(key, false), // on blur: a mouse round-trip must not leave the field frozen
    note: (key: string) =>
      flagged.has(key) ? (
        <p
          role="alert"
          data-testid="qty-negative-note"
          title={QTY_NEGATIVE_NOTE}
          className="mt-0.5 text-xs text-danger"
        >
          <span>{QTY_NEGATIVE_NOTE_SHORT}</span>
          <span className="sr-only"> {QTY_NEGATIVE_NOTE_REST}</span>
        </p>
      ) : null,
  };
}
