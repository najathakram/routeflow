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
    <div className="max-w-[16rem] truncate text-xs text-amber-700" title={text}>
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

const MODES = {
  open: {
    button: "Dispute",
    aria: "Dispute",
    prefix: "dispute-form",
    label: "Reason",
    submit: "Save dispute",
    done: "Marked as disputed. Find it under Disputed.",
  },
  resolve: {
    button: "Resolve",
    aria: "Resolve dispute for",
    prefix: "resolve-form",
    label: "Resolution note",
    submit: "Save resolution",
    done: "Dispute resolved.",
  },
} as const;

/**
 * W-1984: Dispute (a reason; a flag only, it moves no money, the row moves to the Disputed lens) and Resolve (a note;
 * the invoice returns to the Overdue list) on a Follow up row.
 */
export function FollowUpDispute({
  invoiceId,
  invoiceNumber,
  mode,
}: {
  invoiceId: string;
  invoiceNumber: string | null;
  mode: keyof typeof MODES;
}) {
  const { toast } = useToast();
  const open = useOpenDispute();
  const resolve = useResolveDispute();
  const [show, setShow] = React.useState(false);
  const m = MODES[mode];
  const formId = `${m.prefix}-${invoiceId}`;
  const pending = open.isPending || resolve.isPending;
  const done = {
    onSuccess: (data: unknown) => {
      setShow(false);
      const already = (data as { resolved?: boolean } | undefined)?.resolved === false;
      toast(
        already
          ? { title: "This dispute was already resolved. Nothing changed." }
          : { title: m.done, variant: "success" },
      );
      document.getElementById("follow-up-heading")?.focus();
    },
  };
  return (
    <>
      <WriteButton
        variant="secondary"
        size="sm"
        aria-label={`${m.aria} ${invoiceNumber ?? "invoice"}`}
        aria-expanded={show}
        aria-controls={formId}
        onClick={() => setShow((o) => !o)}
      >
        {m.button}
      </WriteButton>
      {show && (
        <TextForm
          id={formId}
          label={m.label}
          submit={m.submit}
          pending={pending}
          onCancel={() => setShow(false)}
          onSubmit={(text) =>
            mode === "open"
              ? open.mutate({ invoiceId, reason: text }, done)
              : resolve.mutate({ invoiceId, note: text }, done)
          }
        />
      )}
    </>
  );
}
