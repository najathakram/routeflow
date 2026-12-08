import * as React from "react";

/**
 * W-1870 r2 (FEEL-1): when a dialog closes (Escape, Cancel, X) focus goes back to the control that opened it. The
 * opener is read in a layout effect, before the dialog's own focus trap moves focus in. When that node is gone (the
 * dialog was opened from a menu item that has since unmounted) `fallback()` is focused instead.
 */
export function useReturnFocus(open: boolean, fallback: () => HTMLElement | null) {
  const opener = React.useRef<Element | null>(null);
  const was = React.useRef(false);
  const fb = React.useRef(fallback);
  fb.current = fallback;
  React.useLayoutEffect(() => {
    if (open && !was.current) opener.current = document.activeElement;
    if (!open && was.current) {
      const node = opener.current;
      opener.current = null;
      // after the dialog library's own restore, so the opener wins
      setTimeout(() => {
        const target =
          node instanceof HTMLElement && node.isConnected && node !== document.body
            ? node
            : fb.current();
        target?.focus();
      }, 0);
    }
    was.current = open;
  }, [open]);
}
