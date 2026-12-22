import * as React from "react";

/**
 * Which in-app page sits behind the current history entry (W-2538). "The last page seen" alone is wrong after a browser
 * Back or Forward, so the answer is stamped on the entry itself when it is first reached; the module copy survives a
 * same-page `router.replace`, which drops the stamp.
 */
const KEY = "__rfFrom";
let path: string | null = null;
let from: string | null = null;
let popped = false;

/** Mounted once, in the dashboard shell. */
export function useTrackEntry(pathname: string) {
  React.useEffect(() => {
    const onPop = () => {
      // a popstate that stays on the page (a guard's sentinel, a sheet closing) changes nothing
      if (window.location.pathname !== path) popped = true;
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  React.useEffect(() => {
    if (path === pathname) return;
    const stamped = window.history.state?.[KEY] as string | undefined;
    from = stamped ?? (popped ? null : path);
    path = pathname;
    popped = false;
    if (from && !stamped) window.history.replaceState({ ...window.history.state, [KEY]: from }, "");
  }, [pathname]);
}

export const cameFrom = () => from;

export function resetEntryTracking() {
  path = null;
  from = null;
  popped = false;
  window.history.replaceState(null, "");
}
