import * as React from "react";
import { useInsetBarRef } from "@/hooks/useBottomBarInset";

/**
 * Height of a fixed bottom bar, kept current by a ResizeObserver (the pattern the counter uses for
 * `--counter-main-pb`). The page turns it into bottom padding, so a bar that wraps to several rows at
 * phone width never covers the last form control. Returns `[height, callbackRef]`.
 */
export function useBarHeight(): [number, (el: HTMLElement | null) => void] {
  const [height, setHeight] = React.useState(0);
  const observer = React.useRef<ResizeObserver | null>(null);
  const ref = React.useCallback((el: HTMLElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!el) return;
    const measure = () => setHeight(el.offsetHeight);
    measure();
    if (typeof ResizeObserver !== "undefined") {
      observer.current = new ResizeObserver(measure);
      observer.current.observe(el);
    }
  }, []);
  return [height, ref];
}

/** Lifts every message (the toast viewport reads it, B1182) `px` + 12 off the page's bottom edge; 0 leaves it alone. */
export function useToastInset(px: number) {
  React.useEffect(() => {
    if (px <= 0) return;
    const root = document.documentElement.style;
    root.setProperty("--toast-bottom-inset", `${px + 12}px`);
    return () => {
      root.removeProperty("--toast-bottom-inset");
    };
  }, [px]);
}

/** `useBarHeight` plus the room messages leave for the bar (W-2425) while `active`; one callback ref for the bar. */
export function useBarHeightWithInset(active: boolean): [number, (el: HTMLElement | null) => void] {
  const [height, setEl] = useBarHeight();
  return [height, useInsetBarRef(setEl, active)];
}
