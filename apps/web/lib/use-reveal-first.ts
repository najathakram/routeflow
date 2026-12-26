import * as React from "react";

/**
 * W-2989: call the returned function on a refused Create. After the render it scrolls the first wrong field
 * inside `ref` (else the first notice) into view and focuses it, so the reason is on screen. `data-revealing`
 * is set while it focuses, for a field whose own focus handler would cover the message.
 */
export function useRevealFirst(ref: React.RefObject<HTMLElement | null>) {
  const [refused, setRefused] = React.useState(0);
  React.useEffect(() => {
    if (!refused) return;
    const el =
      ref.current?.querySelector<HTMLElement>('[aria-invalid="true"]') ??
      ref.current?.querySelector<HTMLElement>('[role="alert"]');
    if (!el) return;
    // A notice is not focusable by itself.
    if (!el.matches("input, select, textarea, button")) el.tabIndex = -1;
    el.scrollIntoView?.({ block: "center" });
    el.dataset.revealing = "";
    el.focus({ preventScroll: true });
    delete el.dataset.revealing;
  }, [ref, refused]);
  return React.useCallback(() => setRefused((n) => n + 1), []);
}

/** Spread on a field that has an error message with this id. */
export const invalidProps = (error: string | undefined, id: string) =>
  error ? { "aria-invalid": true, "aria-describedby": id } : {};
