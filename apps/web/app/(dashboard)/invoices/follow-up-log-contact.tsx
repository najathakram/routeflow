"use client";

import * as React from "react";
import { Button, Input, Select, useToast } from "@routeflow/ui/web";
import type { FollowUpRow } from "@routeflow/types/api/follow-up";
import type { CollectionOutcomeValue, ContactChannelValue } from "@routeflow/types/api/enums";
import { useLogContact } from "@/lib/api/follow-up";
import { ownedErrorLine } from "@/lib/read-only-refusal";
import { WriteButton } from "@/lib/read-only-gate";
import { recentContactLine, useRecentContactCtx } from "@/lib/recent-contact";

const HOW = [
  { value: "CALL", label: "Call" },
  { value: "EMAIL", label: "Email" },
  { value: "SMS", label: "Text" },
  { value: "VISIT", label: "Visit" },
];
const BLANK = { channel: "CALL" as ContactChannelValue, outcome: "", note: "" };
const RESULTS = [
  { value: "", label: "None" },
  { value: "NO_ANSWER", label: "No answer" },
  { value: "LEFT_MESSAGE", label: "Left a message" },
];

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
  const [show, setShow] = React.useState(false);
  const [form, setForm] = React.useState(BLANK);
  const [error, setError] = React.useState<string | null>(null);
  const howRef = React.useRef<HTMLSelectElement>(null);
  const sending = React.useRef(false); // a render-free guard: two submits in one tick post once
  const ctx = useRecentContactCtx();
  const log = useLogContact();
  const formId = `log-contact-form-${invoiceId}`;
  const openerId = `log-contact-${invoiceId}`;
  const recent = show ? recentContactLine(lastContact, ctx) : null;

  // Focus follows the form: into How when it opens (clearing a stale failure), back to Log contact on Cancel or Escape.
  React.useEffect(() => {
    if (!show) return;
    setError(null);
    howRef.current?.focus();
  }, [show]);
  const close = () => {
    setShow(false);
    document.getElementById(openerId)?.focus();
  };

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (sending.current) return;
    sending.current = true;
    setError(null);
    log.mutate(
      {
        customerId,
        invoiceId,
        channel: form.channel,
        ...(form.outcome ? { outcome: form.outcome as CollectionOutcomeValue } : {}),
        ...(form.note.trim() ? { note: form.note.trim() } : {}),
      },
      {
        onSuccess: () => {
          setShow(false);
          setForm(BLANK);
          toast({ title: "Contact saved.", variant: "success" });
          document.getElementById("follow-up-heading")?.focus();
        },
        onError: (e) => setError(ownedErrorLine(e, () => "Couldn't save the contact. Try again.")),
        onSettled: () => void (sending.current = false),
      },
    );
  }

  return (
    <>
      <WriteButton
        id={openerId}
        variant="secondary"
        size="sm"
        aria-label={`Log contact for ${invoiceNumber ?? "invoice"}`}
        aria-expanded={show}
        aria-controls={formId}
        onClick={() => setShow((o) => !o)}
      >
        Log contact
      </WriteButton>
      {show && (
        <form
          id={formId}
          className="mt-2 flex flex-wrap items-end gap-2 text-left"
          onSubmit={submit}
          onKeyDown={(e) => e.key === "Escape" && close()}
        >
          {recent && <p className="w-full text-xs text-navy/70">{recent}</p>}
          <Select
            ref={howRef}
            size="sm"
            label="How"
            options={HOW}
            value={form.channel}
            onChange={(e) => setForm({ ...form, channel: e.target.value as ContactChannelValue })}
          />
          <Select
            size="sm"
            label="Result (optional)"
            options={RESULTS}
            value={form.outcome}
            onChange={(e) => setForm({ ...form, outcome: e.target.value })}
          />
          <Input
            label="Note (optional)"
            maxLength={1000}
            placeholder="What did they say?"
            value={form.note}
            onChange={(e) => setForm({ ...form, note: e.target.value })}
            className="h-8 w-64 max-w-full text-xs"
          />
          <Button type="submit" size="sm" disabled={log.isPending}>
            Save contact
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={close}>
            Cancel
          </Button>
          {error && (
            <p role="alert" className="w-full text-xs text-red-700">
              {error}
            </p>
          )}
        </form>
      )}
    </>
  );
}
