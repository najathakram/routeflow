import * as React from "react";

/**
 * While changes are staged nothing may drop them without a word: a reload or closed tab (beforeunload), a click on
 * any in-app link such as the sidebar (the click is stopped before the router sees it), and browser Back or Forward
 * (an extra history entry is kept under the page, so Back lands on the same page and is answered, not obeyed; it is
 * taken off again when the changes are saved or discarded, so a stage-and-save cycle leaves history as it found it).
 * `onBlocked` says why nothing happened. Links that open elsewhere, or only move inside the page, are left alone.
 */
export function useLeaveGuard(active: boolean, onBlocked: () => void) {
  const blocked = React.useRef(onBlocked);
  blocked.current = onBlocked;
  // Declared first, so on unmount its cleanup runs before the guard's: a page that is leaving must not be sent back.
  const mounted = React.useRef(true);
  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  React.useEffect(() => {
    if (!active) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
        return;
      const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || (a.target && a.target !== "_self") || a.hasAttribute("download")) return;
      const to = new URL(a.href, window.location.href);
      if (to.origin !== window.location.origin) return;
      if (to.pathname === window.location.pathname && to.search === window.location.search) return;
      e.preventDefault();
      e.stopPropagation();
      blocked.current();
    };
    const hold = () => window.history.pushState(window.history.state, "", window.location.href);
    const onPop = (e: PopStateEvent) => {
      e.stopImmediatePropagation();
      hold();
      blocked.current();
    };
    hold();
    window.addEventListener("beforeunload", warn);
    document.addEventListener("click", onClick, true);
    window.addEventListener("popstate", onPop, true);
    return () => {
      window.removeEventListener("beforeunload", warn);
      document.removeEventListener("click", onClick, true);
      window.removeEventListener("popstate", onPop, true);
      if (mounted.current) window.history.go(-1); // nothing left to guard: drop the entry `hold` added
    };
  }, [active]);
}
