import * as React from "react";

/** The page-level signal the floating drafts dock reads (below md) to sit above a fixed bottom bar. */
export const BOTTOM_BAR_VAR = "--rf-bottom-bar-h";

/** Height of every mounted bar; the variable carries the tallest, so overlapping bars stay safe. */
const bars = new Map<object, number>();

function publish() {
  const root = document.documentElement;
  const max = Math.max(0, ...bars.values());
  if (bars.size === 0 || max <= 0) root.style.removeProperty(BOTTOM_BAR_VAR);
  else root.style.setProperty(BOTTOM_BAR_VAR, `${max}px`);
}

/**
 * Publishes the height of a fixed bottom bar as `--rf-bottom-bar-h` on <html> while the bar is
 * mounted (ResizeObserver keeps it current, removed on unmount). The drafts dock lives outside
 * <main>, so no page padding can move it; it reads this variable instead (W-1861). Pass `active`
 * false while a conditionally rendered bar is not in the DOM.
 */
export function useBottomBarInset(ref: React.RefObject<HTMLElement | null>, active = true) {
  React.useEffect(() => {
    const el = ref.current;
    if (!active || !el) return;
    const key = {};
    const measure = () => {
      bars.set(key, el.offsetHeight);
      publish();
    };
    measure();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(el);
    return () => {
      observer?.disconnect();
      bars.delete(key);
      publish();
    };
  }, [ref, active]);
}
