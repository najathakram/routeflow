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
    // Focus already sits on something real (a field, select, link, combobox...): never pull it away.
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    document.querySelector<HTMLElement>("[data-skip-target]")?.focus();
  });
}

/** W-1870 PR-10: after the last line is removed, Add line item takes focus (never the body). */
export function focusAddLineNextFrame(): void {
  requestAnimationFrame(() => document.querySelector<HTMLElement>("[data-add-line]")?.focus());
}

/** W-1870 PR-10: after the customer pick, the first line's product field takes focus once the pick's list has closed. */
export function focusRowInputNextFrame(
  rowRefs: React.RefObject<Map<string, HTMLDivElement>>,
  key: string,
): void {
  requestAnimationFrame(() => {
    // Focus already sits on something real (the operator moved on within the frame): never pull it away.
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    rowRefs.current?.get(key)?.querySelector<HTMLElement>("input")?.focus();
  });
}

/**
 * W-1870: when the banner's Dismiss button leaves, focus goes to the first line's product field, or to the customer search
 * when there is no customer and no line has content. A plain notice's Dismiss does the same: the button is gone either way.
 */
export function focusFirstFieldNextFrame(
  rowRefs: React.RefObject<Map<string, HTMLDivElement>>,
  items: ReadonlyArray<{ key: string; productId?: string; description: string }>,
  hasCustomer: boolean,
): void {
  if (items[0] && (hasCustomer || items.some((l) => l.productId || l.description.trim())))
    focusRowInputNextFrame(rowRefs, items[0].key);
  else focusSkipTargetNextFrame();
}
