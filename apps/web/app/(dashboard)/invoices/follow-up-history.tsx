"use client";

import * as React from "react";
import { Button } from "@routeflow/ui/web";
import type { ContactEntryRow } from "@routeflow/types/api/follow-up";
import type {
  CollectionEntryKindValue,
  CollectionOutcomeValue,
  ContactChannelValue,
} from "@routeflow/types/api/enums";
import { useContactHistory } from "@/lib/api/follow-up";
import { fmtCalendarDate } from "@/lib/formatting";
import { tenantDateOf, useTenantTimeZone } from "@/lib/tenant-timezone";

const KIND: Record<CollectionEntryKindValue, string> = {
  ANSWER: "Answer noted",
  SNOOZE_CLEARED: "Snooze cleared",
  REMINDER_SENT: "Reminder emailed",
  CONTACT: "Contact",
  PROMISE: "Promise made",
  PROMISE_CLEARED: "Promise cleared",
  DISPUTE_OPENED: "Dispute opened",
  DISPUTE_RESOLVED: "Dispute resolved",
  COLLECTOR_ASSIGNED: "Collector changed",
  STATEMENT_SENT: "Statement emailed",
};
const CHANNEL: Record<ContactChannelValue, string> = {
  CALL: "Call",
  EMAIL: "Email",
  SMS: "Text",
  VISIT: "Visit",
};
const OUTCOME: Record<CollectionOutcomeValue, string> = {
  NO_ANSWER: "no answer",
  LEFT_MESSAGE: "left a message",
  WILL_PAY: "will pay",
  PAID_ALREADY: "says it was paid",
  DISPUTED: "disputed",
  OTHER: "other",
  RECEIVED: "payment received",
  PARTIALLY_RECEIVED: "part received",
  NOT_RECEIVED: "not received",
  ALREADY_RECORDED: "already recorded",
  REVIEW_LATER: "review later",
};

/** One plain line per entry; a kind this screen does not know reads "Update", never the raw value. */
export function entryLabel(e: ContactEntryRow): string {
  // The promise day is a calendar day: its date part only, never a browser-zone instant.
  if (e.kind === "PROMISE" && e.promiseDate)
    return `Promised for ${fmtCalendarDate(e.promiseDate.slice(0, 10))}`;
  const base = e.kind === "CONTACT" && e.channel ? CHANNEL[e.channel] : (KIND[e.kind] ?? "Update");
  const outcome = e.outcome ? OUTCOME[e.outcome] : undefined;
  return outcome ? `${base}, ${outcome}` : base;
}

/**
 * W-1493 PR-5: the "Last contact: pat, 2 days ago (email)" line of a Follow up row, as the button that opens this
 * customer's contact history. `label` is the words the row already worked out.
 */
export function FollowUpHistory({ customerId, label }: { customerId: string; label: string }) {
  const [open, setOpen] = React.useState(false);
  const panelId = React.useId();
  const zone = useTenantTimeZone();
  const history = useContactHistory(customerId, open);
  const entries = history.data?.pages.flatMap((p) => p.rows) ?? [];
  return (
    <div className="text-xs text-navy/70">
      <button
        type="button"
        className="text-left underline-offset-2 hover:underline max-md:min-h-11"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((v) => !v)}
      >
        {`Last contact: ${label}`}
      </button>
      {open && (
        <div id={panelId} className="mt-1 text-left">
          {history.isError ? (
            <p role="alert">
              Couldn&apos;t load the history.{" "}
              <Button variant="ghost" size="sm" onClick={() => void history.refetch()}>
                Try again
              </Button>
            </p>
          ) : history.isPending ? (
            <p>Loading…</p>
          ) : entries.length === 0 ? (
            <p>Nothing logged yet.</p>
          ) : (
            <ul className="space-y-0.5">
              {entries.map((e) => (
                <li key={e.id}>
                  {`${entryLabel(e)} · ${e.by ?? "Former staff"} · ${fmtCalendarDate(tenantDateOf(e.createdAt, zone))}`}
                </li>
              ))}
            </ul>
          )}
          {history.hasNextPage && (
            <Button
              variant="ghost"
              size="sm"
              disabled={history.isFetchingNextPage}
              onClick={() => void history.fetchNextPage()}
            >
              Show more
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
