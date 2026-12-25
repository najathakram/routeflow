import * as React from "react";

/**
 * W-2989: when `when` changes (a refused Create), scrolls the first match inside `ref` into view and focuses
 * it, so the reason is on screen. Put aria-invalid and aria-describedby on the field to have it read out.
 */
export function useRevealFirst(
  ref: React.RefObject<HTMLElement | null>,
  when: unknown,
  selector = '[aria-invalid="true"]',
) {
  React.useEffect(() => {
    const el = when ? ref.current?.querySelector<HTMLElement>(selector) : null;
    if (!el) return;
    // A notice is not focusable by itself.
    if (!el.matches("input, select, textarea, button")) el.tabIndex = -1;
    el.scrollIntoView?.({ block: "center" });
    el.focus({ preventScroll: true });
  }, [ref, when, selector]);
}

/** Spread on a field that has an error message with this id. */
export const invalidProps = (error: string | undefined, id: string) =>
  error ? { "aria-invalid": true, "aria-describedby": id } : {};
