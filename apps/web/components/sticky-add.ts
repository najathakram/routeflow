import * as React from "react";
import { BOTTOM_BAR_VAR } from "@/hooks/useBottomBarInset";

/** A page's add-a-product box, kept on screen just above its Save bar; -6rem cancels <main>'s pb-24 (as StickyEditBar does). */
export const STICKY_ADD_BOTTOM =
  "group/add sticky bottom-[calc(var(--rf-bottom-bar-h,0px)-6rem)] z-10 bg-white py-1";

const TOAST_INSET = "--toast-bottom-inset";

/** Results open up, or down (`data-down`) where only that side has room; --rf-add-room is that room. Messages stay off the box. */
export function useAddBoxRoom(ref: React.RefObject<HTMLElement | null>) {
  React.useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const root = document.documentElement.style;
    const measure = () => {
      const box = el.getBoundingClientRect();
      const top = document.getElementById("main-content")?.getBoundingClientRect().top ?? 0;
      const bar = parseFloat(root.getPropertyValue(BOTTOM_BAR_VAR)) || 0;
      const above = box.top - top - 8;
      const below = window.innerHeight - bar - box.bottom - 8;
      const up = above >= Math.min(208, below);
      el.toggleAttribute("data-down", !up);
      el.style.setProperty("--rf-add-room", `${up ? above : below}px`);
      // A message is at most 400 px from the right edge and about 100 px tall: beside or under the box it stays where it is.
      const lift = `${up && below < 100 && box.right > window.innerWidth - 400 ? window.innerHeight - box.top + 8 : 0}px`;
      // Only a change: a write on <html> restyles the whole page.
      if (root.getPropertyValue(TOAST_INSET) !== lift) root.setProperty(TOAST_INSET, lift);
    };
    measure();
    window.addEventListener("scroll", measure, true);
    window.addEventListener("resize", measure);
    return () => {
      window.removeEventListener("scroll", measure, true);
      window.removeEventListener("resize", measure);
    };
  }); // every render: a new line or a taller Save bar moves the box
  React.useEffect(() => () => void document.documentElement.style.removeProperty(TOAST_INSET), []);
}
