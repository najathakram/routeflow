"use client";

import { useId } from "react";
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
  names,
  quiet,
  action,
  label,
  onAction,
  onScanKey,
}: {
  text: string;
  /** What the button would change, all of it: read with the button, not out loud by itself. */
  names?: string;
  /** One of many on the page (a moved line's own Undo): not a live region. */
  quiet?: boolean;
  /** The button's words; none = a note. */
  action?: string;
  /** Its full name for a screen reader, where many say the same. */
  label?: string;
  onAction?: (e: React.MouseEvent<HTMLButtonElement>) => void;
  onScanKey?: () => void;
}) {
  const namesId = useId();
  return (
    <div className="col-span-full flex flex-wrap items-center gap-2 text-sm text-navy md:order-last md:justify-end">
      <span role={quiet ? undefined : "status"} tabIndex={-1} className="min-w-0 break-words">
        {text}
      </span>
      {names && (
        <span id={namesId} className="min-w-0 basis-full break-words md:text-right">
          {names}
        </span>
      )}
      {/* one button for offer and Undo; a held Enter or Space presses it once */}
      {action && (
        <Button
          type="button"
          variant="secondary"
          className={quiet ? "min-h-11" : "min-h-11 max-md:w-full"}
          aria-label={label}
          aria-describedby={names ? namesId : undefined}
          onMouseDown={(e) => e.preventDefault()}
          onKeyDown={(e) => {
            if (startsScanRun(e, e.currentTarget)) {
              if (onScanKey) onScanKey();
              else e.currentTarget.parentElement?.querySelector("span")?.focus();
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
