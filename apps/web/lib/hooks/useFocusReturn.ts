import * as React from "react";

/** Radix content's first control that is not the Close X: a field first, else the first button (Cancel). */
function firstControl(container: Element): HTMLElement | null {
  const live = (el: HTMLElement) =>
    !el.hasAttribute("disabled") && el.getAttribute("aria-label") !== "Close";
  const fields = Array.from(
    container.querySelectorAll<HTMLElement>(
      'input:not([type="hidden"]), select, textarea, [role="radio"], [role="combobox"]',
    ),
  ).filter(live);
  if (fields[0]) return fields[0];
  // No field: Cancel is the one safe landing (Enter does nothing). Never a chip or row button that changes the send.
  const buttons = Array.from(container.querySelectorAll<HTMLElement>("button")).filter(live);
  return buttons.find((b) => b.textContent?.trim() === "Cancel") ?? buttons[0] ?? null;
}

/**
 * Modals that open from a plain button (not a Radix trigger) would drop focus to <body> on close. Remember what had
 * focus as the dialog opened and hand it back as it closes (B1424). When that control is gone (the dialog was opened
 * from a menu item that has since unmounted) `fallback` supplies the control to focus instead. Wire the two returned
 * handlers to Modal's `onOpenAutoFocus` / `onCloseAutoFocus`.
 *
 * `focusFirst` (W-1870 feel): Radix opens a Modal on its Close X (first in the DOM); with this option focus goes to
 * the dialog's first field instead, or its Cancel button (else first non-Close button) when there is no field.
 */
export function useFocusReturn(
  fallback?: () => HTMLElement | null,
  options?: { focusFirst?: boolean },
) {
  const opener = React.useRef<HTMLElement | null>(null);
  return {
    onOpenAutoFocus: (event?: Event) => {
      opener.current =
        document.activeElement instanceof HTMLElement && document.activeElement !== document.body
          ? document.activeElement
          : null; // <body> is no opener: the fallback takes over
      if (options?.focusFirst && event?.target instanceof Element) {
        const first = firstControl(event.target);
        if (first) {
          event.preventDefault();
          first.focus();
        }
      }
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
