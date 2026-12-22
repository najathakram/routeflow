import * as React from "react";
import { declaredParentNow } from "./page-parent";

/**
 * Which in-app page sits behind the current history entry (W-2538). Only a push knows: it stamps the page being left
 * on the entry it creates, so Back, Forward and a reload read the right answer off the entry itself. A replace leaves
 * the entry behind where it was: it keeps the stamp on the same page and drops it when the page changes.
 *
 * The stamp is the pathname, so a list keeps counting as itself whatever its query. The exception is a screen that names
 * its own pathname as its parent (a settings `?tab=`): it is not that page, so it is stamped with its query and matches
 * neither a parent nor a menu name.
 */
const KEY = "__rfFrom";
const listeners = new Set<() => void>();
// Next writes history inside an insertion effect, where React refuses a synchronous update.
const changed = () => queueMicrotask(() => listeners.forEach((listener) => listener()));
let watching = false;

function watchHistory() {
  if (watching) return;
  watching = true;
  const { history } = window;
  const push = history.pushState;
  const replace = history.replaceState;
  history.pushState = function (data, unused, url) {
    const { pathname, search } = window.location;
    const screen = declaredParentNow()?.href === pathname;
    push.call(this, { ...data, [KEY]: screen ? pathname + search : pathname }, unused, url);
    changed();
  };
  history.replaceState = function (data, unused, url) {
    const samePage =
      url == null || new URL(url, window.location.href).pathname === window.location.pathname;
    const kept: string | undefined = samePage ? this.state?.[KEY] : undefined;
    replace.call(this, kept || data?.[KEY] ? { ...data, [KEY]: kept } : data, unused, url);
    changed();
  };
}

/** Mounted once, in the dashboard shell. */
export function useTrackEntry() {
  React.useEffect(watchHistory, []);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("popstate", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("popstate", listener);
  };
}

export function useCameFrom(): string | null {
  return React.useSyncExternalStore(
    subscribe,
    () => (window.history.state?.[KEY] as string | undefined) ?? null,
    () => null,
  );
}
