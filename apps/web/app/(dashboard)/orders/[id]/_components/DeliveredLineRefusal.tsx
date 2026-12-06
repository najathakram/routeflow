"use client";

import { Button } from "@routeflow/ui/web";
import { Lock, RotateCcw } from "lucide-react";

/**
 * W-1762: the save of an edit that touched a DELIVERED line was refused (409 LINE_ALREADY_DELIVERED). A toast fades, so the
 * refusal also stays here, above the lines, with the way out: "Reopen order" (the same reopen flow as the button at the
 * top of the page) or, when the order cannot be reopened, why. The server rule is unchanged.
 */
export function DeliveredLineRefusal({
  canReopen,
  whyNot,
  onReopen,
}: {
  canReopen: boolean;
  /** Said instead of the action when the order cannot be reopened (a paid sale, a role that cannot reopen). */
  whyNot: string;
  onReopen: () => void;
}) {
  return (
    <div
      role="alert"
      data-testid="delivered-line-refusal"
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-surface-border bg-surface-raised p-3"
    >
      <p className="flex min-w-0 flex-1 items-start gap-1.5 text-sm text-navy">
        <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <span>
          A delivered line can&apos;t be changed or removed. Nothing was saved.{" "}
          {canReopen
            ? "To change it, reopen the order. Undelivered lines can still be edited."
            : whyNot}
        </span>
      </p>
      {canReopen && (
        <Button
          size="sm"
          variant="secondary"
          leftIcon={<RotateCcw className="h-4 w-4" />}
          onClick={onReopen}
        >
          Reopen order
        </Button>
      )}
    </div>
  );
}
