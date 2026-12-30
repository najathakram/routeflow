import * as React from "react";

/**
 * Where the "Drafts (n)" button is portaled (W-1765). The dashboard header renders an empty `<DraftDockSlot />`
 * (components/DraftDockSlot.tsx) that registers its element here; the draft dock, mounted once in the dashboard layout,
 * reads the element and portals the button into it. A tiny external store rather than a `getElementById` lookup or a
 * context, because the two sit in different subtrees and the header comes and goes (the till has its own):
 * `useSyncExternalStore` re-renders the dock the moment the slot appears or goes.
 */
let slot: HTMLElement | null = null;
const listeners = new Set<() => void>();

/** The slot's ref callback: the element on mount, null on unmount. Re-registering the same element is a no-op. */
export function registerDraftDockSlot(el: HTMLElement | null): void {
  if (slot === el) return;
  slot = el;
  listeners.forEach((l) => l());
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

/** The registered slot element, or null while no dashboard header is mounted. Server and first render read null. */
export function useDraftDockSlot(): HTMLElement | null {
  return React.useSyncExternalStore(
    subscribe,
    () => slot,
    () => null,
  );
}
