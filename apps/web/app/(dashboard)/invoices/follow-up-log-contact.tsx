"use client";

import * as React from "react";
import { Button, useToast } from "@routeflow/ui/web";
import type { FollowUpRow } from "@routeflow/types/api/follow-up";
import type { CollectionOutcomeValue, ContactChannelValue } from "@routeflow/types/api/enums";
import { useAuth } from "@/lib/auth-context";
import { useLogContact } from "@/lib/api/follow-up";
import { recentContactLine } from "@/lib/recent-contact";
import { useTenantTimeZone, useTenantToday } from "@/lib/tenant-timezone";

const HOW: [ContactChannelValue, string][] = [
  ["CALL", "Call"],
  ["EMAIL", "Email"],
  ["SMS", "Text"],
  ["VISIT", "Visit"],
];
const RESULTS: [CollectionOutcomeValue, string][] = [
  ["NO_ANSWER", "No answer"],
  ["LEFT_MESSAGE", "Left a message"],
];
const FIELD = "block h-9 rounded border border-surface-border bg-white px-2 text-sm";

/**
 * W-1493 PR-2: Log contact on a Follow up row. Writes one CONTACT entry (call, email, text or visit, an optional
 * result and note) through POST /collections/contacts. A contact inside 3 days is shown as information, never a confirm.
 */
export function FollowUpLogContact({
  invoiceId,
  invoiceNumber,
  customerId,
  lastContact,
}: {
  invoiceId: string;
  invoiceNumber: string | null;
  customerId: string;
  lastContact: FollowUpRow["lastContact"];
}) {
  const { toast } = useToast();
  const { user } = useAuth();
  const zone = useTenantTimeZone();
  const today = useTenantToday();
  const log = useLogContact();
  const [show, setShow] = React.useState(false);
  const [channel, setChannel] = React.useState<ContactChannelValue>("CALL");
  const [outcome, setOutcome] = React.useState("");
  const [note, setNote] = React.useState("");
  const [failed, setFailed] = React.useState(false);
  const formId = `log-contact-form-${invoiceId}`;
  const recent = show ? recentContactLine(lastContact, { zone, today, userId: user?.id }) : null;

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (log.isPending) return;
    setFailed(false);
    log.mutate(
      {
        customerId,
        invoiceId,
        channel,
        ...(outcome ? { outcome: outcome as CollectionOutcomeValue } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      },
      {
        onSuccess: () => {
          setShow(false);
          setChannel("CALL");
          setOutcome("");
          setNote("");
          toast({ title: "Contact saved.", variant: "success" });
          document.getElementById("follow-up-heading")?.focus();
        },
        onError: () => setFailed(true),
      },
    );
  }

  return (
    <>
      <Button
        variant="secondary"
        size="sm"
        aria-label={`Log contact for ${invoiceNumber ?? "invoice"}`}
        aria-expanded={show}
        aria-controls={formId}
        onClick={() => setShow((o) => !o)}
      >
        Log contact
      </Button>
      {show && (
        <form
          id={formId}
          className="mt-2 flex flex-wrap items-end gap-2 text-left"
          onSubmit={submit}
        >
          {recent && <p className="w-full text-xs text-navy/70">{recent}</p>}
          <label className="text-xs">
            How
            <select
              value={channel}
              onChange={(e) => setChannel(e.target.value as ContactChannelValue)}
              className={FIELD}
            >
              {HOW.map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label className="text-xs">
            Result (optional)
            <select value={outcome} onChange={(e) => setOutcome(e.target.value)} className={FIELD}>
              <option value="">None</option>
              {RESULTS.map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label className="text-xs">
            Note (optional)
            <input
              maxLength={1000}
              placeholder="What did they say?"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              className={`${FIELD} w-64 max-w-full`}
            />
          </label>
          <Button type="submit" size="sm" disabled={log.isPending}>
            Save contact
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => setShow(false)}>
            Cancel
          </Button>
          {failed && (
            <p role="alert" className="w-full text-xs text-red-700">
              Couldn&apos;t save the contact. Try again.
            </p>
          )}
        </form>
      )}
    </>
  );
}
