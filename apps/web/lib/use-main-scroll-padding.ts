import * as React from "react";

/**
 * A fixed bottom bar floats over the dashboard's scroller (`#main-content`). While the bar has a height, the
 * scroller's `scroll-padding-bottom` is that height, so a field that takes focus (Tab, a click) or a dropdown
 * that opens scrolls clear of the bar. With `padBottom` the scroller's own `padding-bottom` grows by the same
 * amount, so the last card can scroll up out from under the bar. Both previous values are put back on cleanup.
 * Nothing happens when `#main-content` is missing or the height is 0.
 */
export function useMainScrollPadding(heightPx: number, opts?: { padBottom?: boolean }): void {
  const padBottom = opts?.padBottom ?? false;
  React.useEffect(() => {
    const main = document.getElementById("main-content");
    if (!main || heightPx <= 0) return;
    const before = main.style.getPropertyValue("scroll-padding-bottom");
    main.style.setProperty("scroll-padding-bottom", `${heightPx}px`);
    const padBefore = main.style.getPropertyValue("padding-bottom");
    if (padBottom) {
      const pad = Number(getComputedStyle(main).paddingBottom.replace("px", ""));
      main.style.setProperty("padding-bottom", `${(Number.isFinite(pad) ? pad : 0) + heightPx}px`);
    }
    return () => {
      if (before) main.style.setProperty("scroll-padding-bottom", before);
      else main.style.removeProperty("scroll-padding-bottom");
      if (padBottom) {
        if (padBefore) main.style.setProperty("padding-bottom", padBefore);
        else main.style.removeProperty("padding-bottom");
      }
    };
  }, [heightPx, padBottom]);
}
