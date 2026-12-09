import * as React from "react";

/**
 * Escape closes an inner window by the caller's own close, and NOT the Radix Modal around it (which reads Escape at the
 * document, also in capture, and would discard the typed form). Read at the window in the capture phase so it works
 * wherever focus sits. An open list sets `aria-controls` on its input and takes the first Escape: we only mark the event
 * handled (`preventDefault`, which Radix honours by not dismissing) and let it reach the list. During IME composition
 * that Escape cancels the composition, so we do not close, but still mark it handled.
 */
export function useEscapeClosesInner(isOpen: boolean, closeRef: { current: () => void }) {
  React.useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (e.isComposing || e.keyCode === 229) {
        e.preventDefault();
        return;
      }
      e.preventDefault();
      if ((e.target as Element | null)?.hasAttribute?.("aria-controls")) return; // the list closes itself
      e.stopPropagation();
      closeRef.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [isOpen, closeRef]);
}
