"use client";

import * as React from "react";

/**
 * apple-ux r5 N10 + W-671: Save Changes on Edit Items closes the editor and the Line Items card shrinks (a 7-line order:
 * about 3100 px to 1360 px). Cancelling, publishing away or merely opening the editor never scrolls.
 *
 * Below `lg` the collapse and the scroll are ONE movement: a layout effect, in the commit that closes the editor
 * and before paint, sets the scroll container's position, so no frame shows the browser's clamped intermediate
 * position and no animation starts after the collapse. The row the operator last touched in the editor (the
 * `data-line-id` it shares with its read-only row) lands mid-screen, clear of the toast at the bottom; a save that
 * touched no row (or only a new line, which the read view names differently) brings the card top into view as
 * before. The set is instant, so reduced motion ends in the same place. Focus moves to that row (or the card) so it
 * is not lost to the page body when the editor unmounts. At `lg` and up, where the two-column layout already kept
 * the edited row on screen, the earlier smooth scroll to the card top is unchanged.
 *
 * `markSaved()` is called from the save's success handler. The scroll container is the nearest scrolling ancestor
 * (the dashboard's inner `<main>`), never `window`.
 */
const WIDE = "(min-width: 1024px)";
const CONTROL = "button, input, select, textarea, [role='button'], [contenteditable]";

function matches(query: string): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia(query).matches;
}

function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const overflowY = getComputedStyle(p).overflowY;
    if (overflowY === "auto" || overflowY === "scroll") return p;
  }
  return null;
}

/** The read-only row for a line; the editor's own row is gone by now, and a hidden twin (table vs cards) has no box. */
function visibleRow(card: HTMLElement, lineId: string): HTMLElement | null {
  for (const el of card.querySelectorAll<HTMLElement>("[data-line-id]")) {
    if (el.getAttribute("data-line-id") !== lineId) continue;
    const r = el.getBoundingClientRect();
    if (r.width > 0 || r.height > 0) return el;
  }
  return null;
}

function focusQuietly(el: HTMLElement) {
  if (document.activeElement && document.activeElement !== document.body) return;
  if (!el.hasAttribute("tabindex")) {
    el.setAttribute("tabindex", "-1");
    el.addEventListener("blur", () => el.removeAttribute("tabindex"), { once: true });
  }
  el.focus({ preventScroll: true });
}

export function useScrollAfterSave(isEditing: boolean) {
  const cardRef = React.useRef<HTMLDivElement>(null);
  const pending = React.useRef(false);
  const lastLine = React.useRef<string | null>(null);

  // While the editor is open, remember the line the operator last touched.
  React.useEffect(() => {
    const card = cardRef.current;
    if (!isEditing || !card) return;
    lastLine.current = null;
    const note = (e: Event) => {
      // A tap on a row's plain body (to close the keyboard, say) is not an edit: only a control counts.
      const el = e.target as Element | null;
      if (!el?.closest?.(CONTROL)) return;
      const id = el.closest("[data-line-id]")?.getAttribute("data-line-id");
      if (id) lastLine.current = id;
    };
    const events = ["input", "change", "click"] as const;
    events.forEach((name) => card.addEventListener(name, note));
    return () => events.forEach((name) => card.removeEventListener(name, note));
  }, [isEditing]);

  // Narrow screens: same commit as the collapse, before paint.
  React.useLayoutEffect(() => {
    const card = cardRef.current;
    if (isEditing || !pending.current || !card || matches(WIDE)) return;
    pending.current = false;
    const row = lastLine.current ? visibleRow(card, lastLine.current) : null;
    const target = row ?? card;
    const box = scrollParent(card);
    if (box) {
      const b = box.getBoundingClientRect();
      const t = target.getBoundingClientRect();
      // The card top goes to the container's top; a row lands mid-screen, which keeps it clear of the toast.
      // The card top honours the card's own scroll-margin-top (scroll-mt-16), as scrollIntoView did.
      const margin = parseFloat(getComputedStyle(card).scrollMarginTop) || 0;
      const gap = row ? Math.max(0, (b.height - t.height) / 2) : margin;
      const delta = t.top - b.top - gap;
      box.scrollTop = Math.max(0, box.scrollTop + delta);
    } else {
      card.scrollIntoView?.({ block: "start", behavior: "auto" });
    }
    focusQuietly(target);
  }, [isEditing]);

  // Wide screens: today's rule, a smooth scroll of the card top once the editor has closed.
  React.useEffect(() => {
    if (isEditing || !pending.current) return;
    pending.current = false;
    const reduced = matches("(prefers-reduced-motion: reduce)");
    cardRef.current?.scrollIntoView?.({ block: "start", behavior: reduced ? "auto" : "smooth" });
  }, [isEditing]);

  const markSaved = React.useCallback(() => {
    pending.current = true;
  }, []);
  return { cardRef, markSaved };
}
