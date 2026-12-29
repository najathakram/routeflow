"use client";

import * as React from "react";
import { API_ERROR_CODES } from "@routeflow/types";
import { Button, cn } from "@routeflow/ui/web";
import { useSaveInvoiceNote, type Invoice } from "@/lib/api/invoices";
import { heldInvoiceNote } from "@/lib/held-invoice-note";
import { WriteButton, useReadOnlyGate } from "@/lib/read-only-gate";

/** What a person may type; a longer note (two orders merged) can still be edited at its own length. */
const TYPED_MAX = 1000;

/** W-3530: the box for the staff's private note on an invoice. No customer, driver or paper ever carries it. */
export function PrivateNoteField({
  value,
  onChange,
  max = TYPED_MAX,
  ...rest
}: {
  value: string;
  onChange: (value: string) => void;
  max?: number;
} & Omit<React.ComponentPropsWithoutRef<"textarea">, "value" | "onChange">) {
  const hint = React.useId();
  return (
    <>
      <textarea
        rows={3}
        maxLength={max}
        aria-label="Private note"
        aria-describedby={hint}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="w-full resize-y rounded-lg border border-surface-border bg-white px-3 py-2 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
        {...rest}
      />
      <p id={hint} className="text-xs text-navy/70">
        Only your team sees this.
      </p>
    </>
  );
}

/** The note on a saved invoice of any status. Someone else's words are never replaced unseen: they show first. */
export function InvoiceNote({
  invoiceId,
  note,
  onClose,
}: {
  invoiceId: string;
  note: string | null | undefined;
  /** In the list: closes the box, also after a save. */
  onClose?: () => void;
}) {
  const save = useSaveInvoiceNote();
  const { readOnly } = useReadOnlyGate();
  const latest = note ?? "";
  const [text, setText] = React.useState(latest);
  // The saved note this person is looking at; the server refuses a save over any other.
  const [seen, setSeen] = React.useState(latest);
  const [theirs, setTheirs] = React.useState<string | null>(null);
  const [failed, setFailed] = React.useState(false);
  const changed = text.trim() !== seen.trim();

  const submit = (value: string, expected = seen) => {
    if (save.isPending) return;
    save.mutate(
      { id: invoiceId, note: value, expected: expected || null },
      {
        onSuccess: ({ staffNote }) => {
          setSeen(staffNote ?? "");
          setText(staffNote ?? "");
          setTheirs(null);
          setFailed(false);
          onClose?.();
        },
        onError: (err) => {
          const body = (err as { response?: { data?: { code?: string; note?: string | null } } })
            .response?.data;
          const conflict = body?.code === API_ERROR_CODES.INVOICE_NOTE_CHANGED;
          setFailed(!conflict);
          if (!conflict) return;
          setSeen(body?.note ?? "");
          setTheirs(body?.note ?? "");
        },
      },
    );
  };

  // A fresh read brought another text: shown, unless this person has typed something.
  React.useEffect(() => {
    if (changed) return;
    setSeen(latest);
    setText(latest);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the read alone triggers it
  }, [latest]);

  // Typed on New invoice: saved now that the invoice exists.
  React.useEffect(() => {
    const held = heldInvoiceNote(invoiceId);
    if (!held) return;
    setText(held);
    submit(held, ""); // written before the invoice had any note
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the invoice opens
  }, [invoiceId]);

  return (
    <div className="space-y-1.5">
      {theirs !== null && (
        <div role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
          <p className="font-medium">Someone changed this note.</p>
          <p className="whitespace-pre-line break-words">{theirs || "They removed it."}</p>
          <p className="mt-1">Yours is below and isn&apos;t saved. Save to replace theirs.</p>
        </div>
      )}
      <PrivateNoteField
        value={text}
        onChange={setText}
        max={Math.max(TYPED_MAX, seen.length)}
        readOnly={save.isPending}
        autoFocus={!!onClose}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !changed) return onClose?.(); // typed text goes only with Cancel
          if (e.key !== "Enter" || !(e.ctrlKey || e.metaKey) || !changed || readOnly) return;
          e.preventDefault();
          submit(text);
        }}
      />
      {failed && changed && (
        <p role="alert" className="text-sm text-danger">
          Not saved yet. Press Save note to try again.
        </p>
      )}
      {(changed || onClose) && (
        <div className="flex flex-wrap gap-2">
          {changed && (
            <WriteButton
              size="sm"
              className="max-md:min-h-[44px]"
              loading={save.isPending}
              onClick={() => submit(text)}
            >
              Save note
            </WriteButton>
          )}
          {onClose && (
            <Button
              size="sm"
              variant="secondary"
              className="max-md:min-h-[44px]"
              aria-expanded
              onClick={onClose}
            >
              {changed ? "Cancel" : "Close"}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

/** The note in the invoices list: two lines, then More; the same box opens in the row, never the invoice. */
export function InvoiceNoteCell({ inv, card }: { inv: Invoice; card?: boolean }) {
  const [open, setOpen] = React.useState(false);
  const toggle = React.useRef<HTMLButtonElement>(null);
  const wasOpen = React.useRef(false);
  React.useEffect(() => {
    if (wasOpen.current && !open) toggle.current?.focus();
    wasOpen.current = open;
  }, [open]);
  if (open)
    return (
      <div className="relative z-10 min-w-[14rem]" onClick={(e) => e.stopPropagation()}>
        <InvoiceNote invoiceId={inv.id} note={inv.staffNote} onClose={() => setOpen(false)} />
      </div>
    );
  const word = inv.staffNote ? "More" : "Add note";
  return (
    <div className="text-sm text-navy">
      {inv.staffNote && (
        <p className="line-clamp-2 whitespace-pre-line break-words">{inv.staffNote}</p>
      )}
      <button
        ref={toggle}
        type="button"
        aria-expanded={false}
        aria-label={`${word}, private note on ${inv.invoiceNumber}`}
        onClick={(e) => {
          e.stopPropagation();
          setOpen(true);
        }}
        className={cn(
          "relative z-10 text-xs font-medium text-navy/70 underline-offset-2 hover:text-navy hover:underline",
          card && "min-h-[44px] min-w-[44px] text-left",
        )}
      >
        {word}
      </button>
    </div>
  );
}
