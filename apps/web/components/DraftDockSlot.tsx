"use client";

import { registerDraftDockSlot } from "@/lib/draft-dock-slot";

/**
 * The dashboard header's place for the draft dock's "Drafts (n)" button (W-1765). Mount it nowhere else: the store holds
 * one element, so a second slot takes the button and, when it closes, leaves none. It renders empty and `empty:hidden`
 * takes it out of the row's layout, so with no drafts parked there is no button and no gap.
 */
export function DraftDockSlot({ className }: { className?: string }) {
  return (
    <div
      ref={registerDraftDockSlot}
      className={`empty:hidden ${className ?? ""}`.trim()}
      data-testid="draft-dock-slot"
    />
  );
}
