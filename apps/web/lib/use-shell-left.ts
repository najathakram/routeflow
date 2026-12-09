import * as React from "react";

/**
 * A fixed bottom bar spans the window, so on lg+ it would slide under the dashboard's sidebar rail (240 px open, 64 px
 * collapsed). The px from the window's left edge to the shell's scroller (`#main-content`), kept current as the rail
 * opens, collapses or the window resizes: the `left` to give the bar so it starts where the page does. 0 when there is
 * no shell or the sidebar is a drawer (below lg).
 */
const useIsoLayoutEffect = typeof window !== "undefined" ? React.useLayoutEffect : React.useEffect;

export function useShellLeft(active = true): number {
  const [left, setLeft] = React.useState(0);
  useIsoLayoutEffect(() => {
    if (!active) return;
    const main = document.getElementById("main-content");
    if (!main) return;
    const measure = () => setLeft(Math.max(0, Math.round(main.getBoundingClientRect().left)));
    measure();
    window.addEventListener("resize", measure);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(main);
    return () => {
      window.removeEventListener("resize", measure);
      observer?.disconnect();
    };
  }, [active]);
  return left;
}
