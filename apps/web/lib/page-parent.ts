import * as React from "react";

/** Where the header's back control goes, when the page knows better than its route does (W-2538). */
export type PageParent = { href: string; label?: string };

let current: PageParent | null = null;
const listeners = new Set<() => void>();
const publish = (next: PageParent | null) => {
  current = next;
  listeners.forEach((listener) => listener());
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** For code outside React: what the page on screen has declared right now. */
export const declaredParentNow = () => current;

/** A page names its parent (the menu's name when `label` is left out); it is withdrawn when the page leaves. */
export function usePageParent(parent: PageParent | null) {
  const href = parent?.href;
  const label = parent?.label;
  React.useEffect(() => {
    if (!href) return;
    publish({ href, label });
    return () => publish(null);
  }, [href, label]);
}

export function useDeclaredParent(): PageParent | null {
  return React.useSyncExternalStore(
    subscribe,
    () => current,
    () => null,
  );
}
