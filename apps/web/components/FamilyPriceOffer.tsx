"use client";

import { Button } from "@routeflow/ui/web";
import { startsScanRun } from "@/lib/scan-run";

/**
 * W-3138: the one sentence, one button and one Undo of the family price. Never focused by itself; a press hands the
 * cursor to the scan field (on a phone, to the sentence).
 * A scan that starts on the button (Tab back to it) goes to the scan field, or without one to the sentence;
 * a person's Enter presses it.
 */
export function FamilyPriceOffer({
  text,
  action,
  onAction,
  onScanKey,
}: {
  text: string;
  /** The button's words; none = a note. */
  action?: string;
  onAction?: (e: React.MouseEvent<HTMLButtonElement>) => void;
  onScanKey?: () => void;
}) {
  return (
    <div className="col-span-full flex flex-wrap items-center gap-2 text-sm text-navy md:order-last md:justify-end">
      <span role="status" tabIndex={-1} className="min-w-0 break-words">
        {text}
      </span>
      {/* one button for offer and Undo; a held Enter or Space presses it once */}
      {action && (
        <Button
          type="button"
          variant="secondary"
          className="min-h-11 max-md:w-full"
          onMouseDown={(e) => e.preventDefault()}
          onKeyDown={(e) => {
            if (startsScanRun(e, e.currentTarget)) {
              if (onScanKey) onScanKey();
              else (e.currentTarget.previousElementSibling as HTMLElement).focus();
            }
            if (e.repeat && (e.key === "Enter" || e.key === " ")) e.preventDefault();
          }}
          onClick={onAction}
        >
          {action}
        </Button>
      )}
    </div>
  );
}
