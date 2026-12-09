"use client";

import * as React from "react";

/**
 * Focus return for a `Modal` that a handler opens (no Radix trigger, so Radix has nothing to return focus to and it
 * falls to <body> on close). Spread the result onto the Modal: it captures the focused element as the dialog opens
 * and puts focus back there after Escape, Cancel or the X.
 */
export function useModalReturnFocus() {
  const returnFocusTo = React.useRef<HTMLElement | null>(null);
  return {
    onOpenAutoFocus: () => {
      returnFocusTo.current = document.activeElement as HTMLElement | null;
    },
    onCloseAutoFocus: (e: Event) => {
      const el = returnFocusTo.current;
      returnFocusTo.current = null;
      if (el && el.isConnected && el !== document.body) {
        e.preventDefault();
        el.focus();
      }
    },
  };
}
