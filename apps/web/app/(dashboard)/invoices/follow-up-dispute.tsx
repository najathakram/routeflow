"use client";

import * as React from "react";
import { Button, useToast } from "@routeflow/ui/web";
import type { FollowUpRow } from "@routeflow/types/api/follow-up";
import { useOpenDispute, useResolveDispute } from "@/lib/api/follow-up";
import { fmtCalendarDate } from "@/lib/formatting";
import { WriteButton } from "@/lib/read-only-gate";

/** The server's longest reason or note. */
const MAX = 500;

/** W-1984: one line: "Disputed: reason" (opener and day on the Disputed lens); truncated, the full text in the title. */
export function DisputeLine({ dispute }: { dispute: FollowUpRow["dispute"] }) {
  if (!dispute) return null;
  const who = dispute.by ? `${dispute.by}, ` : "";
  const text = `Disputed: ${dispute.reason} (${who}${fmtCalendarDate(dispute.openedAt.slice(0, 10))})`;
  return (
    <div className="max-w-full truncate text-xs text-amber-700" title={text}>
      {text}
    </div>
  );
}

/** W-1984: the reason or note box shared by Dispute and Resolve. Required, at most 500 characters. */
function TextForm({
  id,
  label,
  submit,
  pending,
  onSubmit,
  onCancel,
}: {
  id: string;
  label: string;
  submit: string;
  pending: boolean;
  onSubmit: (text: string) => void;
  onCancel: () => void;
}) {
  const [text, setText] = React.useState("");
  const ref = React.useRef<HTMLInputElement>(null);
  React.useEffect(() => ref.current?.focus(), []);
  return (
    <form
      id={id}
      className="mt-2 flex flex-wrap items-end gap-2 text-left"
      onSubmit={(e) => {
        e.preventDefault();
        if (text.trim()) onSubmit(text.trim());
      }}
    >
      <label className="text-xs">
        {label}
        <input
          ref={ref}
          required
          maxLength={MAX}
          value={text}
          onChange={(e) => setText(e.target.value)}
          className="block h-9 w-64 max-w-full rounded border border-surface-border px-2 text-sm"
        />
      </label>
      <Button type="submit" size="sm" disabled={pending || !text.trim()}>
        {submit}
      </Button>
      <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
        Cancel
      </Button>
    </form>
  );
}

/** W-1984: mark an overdue invoice disputed. A flag only: it moves no money; the row moves to the Disputed lens. */
export function FollowUpDispute({
  invoiceId,
  invoiceNumber,
}: {
  invoiceId: string;
  invoiceNumber: string | null;
}) {
  const { toast } = useToast();
  const open = useOpenDispute();
  const [show, setShow] = React.useState(false);
  const formId = `dispute-form-${invoiceId}`;
  return (
    <>
      <WriteButton
        variant="secondary"
        size="sm"
        aria-label={`Dispute ${invoiceNumber ?? "invoice"}`}
        aria-expanded={show}
        aria-controls={formId}
        onClick={() => setShow((o) => !o)}
      >
        Dispute
      </WriteButton>
      {show && (
        <TextForm
          id={formId}
          label="Reason"
          submit="Save dispute"
          pending={open.isPending}
          onCancel={() => setShow(false)}
          onSubmit={(reason) =>
            open.mutate(
              { invoiceId, reason },
              {
                onSuccess: () => {
                  setShow(false);
                  toast({
                    title:
                      "Marked as disputed. It is off the Overdue list until you resolve it. Nothing about the amount owed changed.",
                    variant: "success",
                  });
                  document.getElementById("follow-up-heading")?.focus();
                },
              },
            )
          }
        />
      )}
    </>
  );
}

/** W-1984: resolve the open dispute with a note; the invoice returns to the Overdue list. */
export function FollowUpResolveDispute({
  invoiceId,
  invoiceNumber,
}: {
  invoiceId: string;
  invoiceNumber: string | null;
}) {
  const { toast } = useToast();
  const resolve = useResolveDispute();
  const [show, setShow] = React.useState(false);
  const formId = `resolve-form-${invoiceId}`;
  return (
    <>
      <WriteButton
        variant="secondary"
        size="sm"
        aria-label={`Resolve dispute for ${invoiceNumber ?? "invoice"}`}
        aria-expanded={show}
        aria-controls={formId}
        onClick={() => setShow((o) => !o)}
      >
        Resolve
      </WriteButton>
      {show && (
        <TextForm
          id={formId}
          label="Resolution note"
          submit="Save resolution"
          pending={resolve.isPending}
          onCancel={() => setShow(false)}
          onSubmit={(note) =>
            resolve.mutate(
              { invoiceId, note },
              {
                onSuccess: () => {
                  setShow(false);
                  toast({
                    title: "Dispute resolved. The invoice is back on the Overdue list.",
                    variant: "success",
                  });
                  document.getElementById("follow-up-heading")?.focus();
                },
              },
            )
          }
        />
      )}
    </>
  );
}
