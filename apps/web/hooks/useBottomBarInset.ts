import * as React from "react";

/** The page-level signal messages read (packages/ui Toast viewport) to sit above a bottom bar. */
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
 * Publishes the height of a bottom bar that lies over the page (fixed or sticky) as `--rf-bottom-bar-h` on <html>
 * while the bar is mounted (ResizeObserver keeps it current, removed on unmount), so messages sit above its buttons
 * (W-2425). A bar that is an ordinary row at this width publishes nothing. Pass `active` false while a conditionally
 * rendered bar is not in the DOM.
 */
export function useBottomBarInset(ref: React.RefObject<HTMLElement | null>, active = true) {
  React.useEffect(() => {
    const el = ref.current;
    if (!active || !el) return;
    const key = {};
    const measure = () => {
      const h = el.offsetHeight;
      const { position } = getComputedStyle(el);
      let over = position === "sticky" ? h : 0;
      // A fixed bar raised off the edge (bottom-6, safe area): the gap under it counts too.
      if (h > 0 && position === "fixed")
        over = Math.max(0, window.innerHeight - el.getBoundingClientRect().top);
      bars.set(key, over);
      publish();
    };
    measure();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(el);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
      bars.delete(key);
      publish();
    };
  }, [ref, active]);
}

/**
 * For a bar that already has a measuring callback ref (a `useBarHeight` setter) and mounts late: one
 * callback ref that feeds the setter and publishes the inset while `active`.
 */
export function useInsetBarRef<T extends HTMLElement>(
  setter: (el: T | null) => void,
  active: boolean,
) {
  const [el, setEl] = React.useState<T | null>(null);
  const ref = React.useMemo(() => ({ current: el }), [el]);
  useBottomBarInset(ref, active);
  return React.useCallback(
    (node: T | null) => {
      setEl(node);
      setter(node);
    },
    [setter],
  );
}
