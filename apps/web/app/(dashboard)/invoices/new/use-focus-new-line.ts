import * as React from "react";

/**
 * W-1870 F05: after Add line item (or Add custom item) the new row's product search takes focus, so typing goes
 * straight into it. `focusNew(key)` remembers the key; the effect focuses that row's first input once it is mounted.
 */
export function useFocusNewLine(
  rowRefs: React.RefObject<Map<string, HTMLDivElement>>,
  items: unknown,
): (key: string) => void {
  const pending = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (!pending.current) return;
    const row = rowRefs.current?.get(pending.current);
    if (!row) return;
    pending.current = null;
    row.querySelector<HTMLElement>("input")?.focus();
  }, [items, rowRefs]);
  return (key) => {
    pending.current = key;
  };
}

/** W-1870 F01: after the chooser pick, the form's first field (marked `data-skip-target`) takes focus on the next frame. */
export function focusSkipTargetNextFrame(): void {
  requestAnimationFrame(() => {
    // Someone already started typing in a field: never pull the caret out from under them.
    const active = document.activeElement;
    if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return;
    document.querySelector<HTMLElement>("[data-skip-target]")?.focus();
  });
}
