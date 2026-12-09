import * as React from "react";

/**
 * Modals that open from a plain button (not a Radix trigger) would drop focus to <body> on close. Remember what had
 * focus as the dialog opened and hand it back as it closes (B1424). When that control is gone (the dialog was opened
 * from a menu item that has since unmounted) `fallback` supplies the control to focus instead. Wire the two returned
 * handlers to Modal's `onOpenAutoFocus` / `onCloseAutoFocus`.
 */
export function useFocusReturn(fallback?: () => HTMLElement | null) {
  const opener = React.useRef<HTMLElement | null>(null);
  return {
    onOpenAutoFocus: () => {
      opener.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    },
    onCloseAutoFocus: (event: Event) => {
      const target = opener.current?.isConnected ? opener.current : (fallback?.() ?? null);
      if (target) {
        event.preventDefault();
        target.focus();
      }
    },
  };
}
