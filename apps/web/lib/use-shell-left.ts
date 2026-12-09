import * as React from "react";

/**
 * A fixed bottom bar spans the window, so on lg+ it would slide under the dashboard's sidebar rail (240 px open, 64 px
 * collapsed) and, on a desktop with a classic scrollbar, under the scroller's own 15 px scrollbar. The px from the window's
 * edges to the shell's scroller (`#main-content`), kept current as the rail opens, collapses or the window resizes: the
 * `left` / `right` to give the bar so it starts and ends where the page does. 0 when there is no shell, the scroller is not
 * laid out, or the sidebar is a drawer (below lg).
 */
const useIsoLayoutEffect = typeof window !== "undefined" ? React.useLayoutEffect : React.useEffect;

export interface ShellInsets {
  left: number;
  /** The scroller's scrollbar (and anything right of it): window width minus the end of its content box. */
  right: number;
}

export function useShellInsets(active = true): ShellInsets {
  const [insets, setInsets] = React.useState<ShellInsets>({ left: 0, right: 0 });
  useIsoLayoutEffect(() => {
    if (!active) return;
    const main = document.getElementById("main-content");
    if (!main) return;
    const measure = () => {
      const left = Math.max(0, Math.round(main.getBoundingClientRect().left));
      const right = main.clientWidth
        ? Math.max(0, Math.round(window.innerWidth - left - main.clientWidth))
        : 0;
      setInsets((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
    };
    measure();
    window.addEventListener("resize", measure);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(main);
    return () => {
      window.removeEventListener("resize", measure);
      observer?.disconnect();
    };
  }, [active]);
  return insets;
}

export function useShellLeft(active = true): number {
  return useShellInsets(active).left;
}
