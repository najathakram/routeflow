import * as React from "react";
import { Button } from "@routeflow/ui/web";
import { DraftDockSlot } from "@/components/DraftDockSlot";
import { useShellLeft } from "@/lib/use-shell-left";
import { useCloseUndo } from "./undo-save";

export interface EditSaveBarProps {
  /** Already-formatted running total (the page's `fmt.format(total)`). */
  totalLabel: string;
  /** "Save changes" where the press can store (a draft, a sent sale), else "Review changes". */
  primaryLabel: string;
  onPrimary: () => void;
  primaryLoading: boolean;
  primaryDisabled: boolean;
  cancelHref: string;
  cancelDisabled: boolean;
  /** The stale and price-layer notices that explain a disabled primary. */
  notices: React.ReactNode;
  /** Callback ref from `useBarHeightWithInset`, so the page can pad itself by the bar's height. */
  barRef: (el: HTMLElement | null) => void;
}

/**
 * W-1870 r2: the edit page's Save, Cancel and running Total in a fixed bottom bar at every width
 * (New sale's pattern). It is rendered right after the Line items card so Tab reaches it after the last
 * line. Handlers, labels and disabled rules are the ones the summary card used to carry; Cancel stays a
 * link so the leave guard still fires. Save comes first in the DOM (Tab reaches it in one press from
 * Add line item); flex-row-reverse keeps it on the right.
 */
export function EditSaveBar(p: EditSaveBarProps) {
  const shellLeft = useShellLeft();
  useCloseUndo();
  return (
    <div
      data-testid="edit-save-bar"
      ref={p.barRef}
      style={{ left: shellLeft }}
      className="fixed bottom-0 right-0 z-40 border-t border-surface-border bg-white px-4 py-3 shadow-[0_-2px_8px_0_rgb(0,0,0,0.06)] md:px-6"
    >
      <div className="mx-auto flex max-w-7xl flex-col gap-2">
        {p.notices}
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 xl:justify-end">
          {/* From xl the summary rail beside the lines shows the Total, so the bar does not repeat it. */}
          <div data-bar-total className="flex items-baseline gap-2 xl:hidden">
            <span className="text-sm font-semibold text-navy">Total</span>
            <span className="text-base font-bold text-navy">{p.totalLabel}</span>
          </div>
          <div className="ml-auto flex flex-row-reverse items-center gap-2">
            <Button
              className="min-h-11"
              onClick={p.onPrimary}
              loading={p.primaryLoading}
              disabled={p.primaryDisabled}
            >
              {p.primaryLabel}
            </Button>
            <Button
              variant="secondary"
              className="min-h-11"
              href={p.cancelHref}
              disabled={p.cancelDisabled}
            >
              Cancel
            </Button>
            {/* DraftDock portals the parked-drafts button here, so it never floats over a line. */}
            <DraftDockSlot />
          </div>
        </div>
      </div>
    </div>
  );
}
