import * as React from "react";

/**
 * Scrolls the element behind the returned ref into view (`block: "nearest"`) once, when `open` turns true. The
 * scroller's `scroll-padding-bottom` / the element's `scroll-margin-bottom` keep it clear of a sticky bar. Default scroll
 * behaviour (`auto`), so reduced motion is respected. W-1870 PR-10 (F02).
 */
export function useRevealNearest<T extends HTMLElement>(open: boolean): React.RefObject<T | null> {
  const ref = React.useRef<T | null>(null);
  React.useEffect(() => {
    if (open) ref.current?.scrollIntoView?.({ block: "nearest" });
  }, [open]);
  return ref;
}
