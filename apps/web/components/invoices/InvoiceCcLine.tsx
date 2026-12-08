"use client";

import * as React from "react";
import { X } from "lucide-react";

/** IF-8b: the addresses a send would copy, minus the customer's own (the api drops that one too). */
export function ccShownFor(
  recipients: readonly string[] | undefined,
  to?: string | null,
): string[] {
  const own = (to ?? "").trim().toLowerCase();
  return (recipients ?? []).filter((a) => a.trim().toLowerCase() !== own);
}

/**
 * IF-8b: the "CC:" line of a send. Each address can be dropped for THIS send only (the business's saved list is
 * changed in Settings > Invoicing, never here); a dropped one stays visible with "Add back", so a slip is one tap to
 * undo. Renders nothing when the list is empty, so a business with no list sees no new line.
 */
export function InvoiceCcLine({
  recipients,
  removed,
  onRemove,
  onRestore,
}: {
  recipients: readonly string[];
  removed: readonly string[];
  onRemove: (address: string) => void;
  onRestore: (address: string) => void;
}) {
  if (recipients.length === 0) return null;
  const kept = recipients.filter((a) => !removed.includes(a));
  const dropped = recipients.filter((a) => removed.includes(a));
  return (
    <div className="space-y-1.5 text-sm" data-testid="invoice-cc-line">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-medium text-navy">CC:</span>
        {kept.length === 0 && <span className="text-navy/70">no one for this send</span>}
        {kept.map((a) => (
          <span
            key={a}
            className="inline-flex items-center gap-1 rounded-full bg-surface-raised py-0.5 pl-2.5 pr-1 text-navy"
          >
            {a}
            <button
              type="button"
              onClick={() => onRemove(a)}
              aria-label={`Don't copy ${a} on this send`}
              title="Don't copy on this send"
              className="flex h-5 w-5 items-center justify-center rounded-full text-navy/70 hover:bg-navy/10 hover:text-navy"
            >
              <X className="h-3 w-3" />
            </button>
          </span>
        ))}
      </div>
      {dropped.length > 0 && (
        <p className="text-xs text-navy/70">
          Not copied on this send:{" "}
          {dropped.map((a, i) => (
            <React.Fragment key={a}>
              {i > 0 && ", "}
              {a}{" "}
              <button
                type="button"
                onClick={() => onRestore(a)}
                aria-label={`Add ${a} back to this send`}
                className="text-accent-deep underline underline-offset-2"
              >
                Add back
              </button>
            </React.Fragment>
          ))}
        </p>
      )}
    </div>
  );
}

/** IF-8b: which addresses staff dropped for the send in front of them (this send only; it starts empty every time). */
export function useCcRemoval() {
  const [removed, setRemoved] = React.useState<string[]>([]);
  return {
    removed,
    remove: (a: string) => setRemoved((r) => (r.includes(a) ? r : [...r, a])),
    restore: (a: string) => setRemoved((r) => r.filter((x) => x !== a)),
    reset: () => setRemoved([]),
  };
}
