"use client";

import { Button } from "@routeflow/ui/web";

/**
 * W-3138: the one sentence, one button and one Undo of the family price. Never focused by itself, and a press
 * keeps focus where it was (a scanner types into the box it was in).
 */
export function FamilyPriceOffer({
  text,
  action,
  onAction,
}: {
  text: string;
  /** The button's words; none = a note. */
  action?: string;
  onAction?: () => void;
}) {
  return (
    <div className="col-span-full flex flex-wrap items-center gap-2 text-sm text-navy md:order-last md:justify-end">
      <span role="status">{text}</span>
      {action && (
        <Button
          key={action}
          type="button"
          variant="secondary"
          className="min-h-11 max-md:w-full"
          onMouseDown={(e) => e.preventDefault()}
          onClick={onAction}
        >
          {action}
        </Button>
      )}
    </div>
  );
}
