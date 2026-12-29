"use client";

import * as React from "react";
import { API_ERROR_CODES } from "@routeflow/types";
import { Button, cn } from "@routeflow/ui/web";
import { useSaveInvoiceNote, type Invoice } from "@/lib/api/invoices";
import {
  dropInvoiceNote,
  dropLandedNote,
  heldInvoiceNote,
  keepTypedNote,
  noteSends,
} from "@/lib/held-invoice-note";
import { WriteButton, useReadOnlyGate } from "@/lib/read-only-gate";

/** What a person may type; a longer note (two orders merged) can still be edited at its own length. */
const TYPED_MAX = 1000;
const SAVED_MAX = 4000; // INVOICE_STAFF_NOTE_MAX in the API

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
        className="max-h-72 min-h-[5.25rem] w-full resize-y [field-sizing:content] rounded-lg border border-surface-border bg-white px-3 py-2 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
        {...rest}
      />
      <p id={hint} aria-live="polite" className="text-xs text-navy/70">
        Only your team sees this.
        {value.length >= max &&
          ` A note holds ${max} characters. ${value.length > max ? "Shorten it to save a change." : "Anything after that is left out."}`}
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
  const server = React.useRef(latest); // the note the invoice has now, as far as this page knows
  const [theirs, setTheirs] = React.useState<string | null>(null);
  const [failed, setFailed] = React.useState(false);
  const changed = text.trim() !== seen.trim();
  const [waiting, setWaiting] = React.useState(false); // for a save New invoice sent
  const busy = save.isPending || waiting;
  const [saved, setSaved] = React.useState<string | null>(null);
  const root = React.useRef<HTMLDivElement>(null);
  const focusBox = () => root.current?.querySelector("textarea")?.focus();

  const submit = () => {
    focusBox(); // the pressed button goes away once the note is saved
    save.mutate(
      { id: invoiceId, note: text, expected: seen || null },
      {
        onSuccess: ({ staffNote }) => {
          server.current = staffNote ?? "";
          setSeen(staffNote ?? "");
          setText(staffNote ?? "");
          setTheirs(null);
          setFailed(false);
          setSaved(staffNote ?? "");
          onClose?.();
        },
        onError: (err) => {
          const body = (err as { response?: { data?: { code?: string; note?: string | null } } })
            .response?.data;
          const conflict = body?.code === API_ERROR_CODES.INVOICE_NOTE_CHANGED;
          setFailed(!conflict);
          if (!conflict) return;
          server.current = body?.note ?? "";
          setSeen(body?.note ?? "");
          setTheirs(body?.note ?? "");
        },
      },
    );
  };

  // A fresh read brought another text: shown, unless this person has typed something.
  React.useEffect(() => {
    server.current = latest;
    dropLandedNote(invoiceId, latest);
    const own = changed && text.trim() !== latest;
    if (own && theirs === null) return;
    setSeen(latest);
    setTheirs(own ? latest : null);
    if (!own) setText(latest);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the read alone triggers it
  }, [latest]);

  // Typed before (here, in the list or on New invoice) and not saved: shown again, and only the person saves it.
  React.useEffect(() => {
    const held = heldInvoiceNote(invoiceId);
    if (!held) return;
    setText(held.note);
    setSeen(held.saved);
    setWaiting(true);
    void noteSends(invoiceId).then((landed) => {
      setWaiting(false);
      const still = heldInvoiceNote(invoiceId);
      if (!still) {
        if (landed) server.current = held.note;
        setText(server.current);
        return setSeen(server.current);
      }
      const other = server.current !== still.saved ? server.current : "";
      setSeen(other || still.saved);
      setTheirs(other || null);
      setFailed(!other);
    });
  }, [invoiceId]);

  return (
    <div ref={root} className="space-y-1.5">
      {theirs !== null && changed && (
        <div role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
          <p className="font-medium">Someone changed this note.</p>
          <p className="whitespace-pre-line break-words">{theirs || "They removed it."}</p>
          <p className="mt-1">Yours is below and isn&apos;t saved. Save to replace theirs.</p>
        </div>
      )}
      <PrivateNoteField
        value={text}
        onChange={(value) => {
          setText(value);
          keepTypedNote(invoiceId, value, seen); // a tab, a sort or another page may take the box away
        }}
        max={Math.min(SAVED_MAX, Math.max(TYPED_MAX, seen.length))}
        readOnly={busy}
        autoFocus={!!onClose}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !changed) return onClose?.(); // typed text goes only with Cancel
          if (e.key !== "Enter" || !(e.ctrlKey || e.metaKey) || !changed || readOnly) return;
          e.preventDefault();
          if (!busy) submit();
        }}
      />
      {failed && changed && (
        <p role="alert" className="text-sm text-danger">
          Not saved yet. {text.length > SAVED_MAX ? "Shorten it first." : "Press Save note."}
        </p>
      )}
      <p aria-live="polite" className="text-xs text-navy/70">
        {saved === text && "Saved"}
      </p>
      {(changed || onClose) && (
        <div className="flex flex-wrap gap-2">
          {changed && (
            <WriteButton
              size="sm"
              className="max-md:min-h-[44px]"
              loading={busy}
              onClick={() => submit()}
            >
              Save note
            </WriteButton>
          )}
          <Button
            size="sm"
            variant="secondary"
            className="max-md:min-h-[44px]"
            aria-expanded={onClose && true}
            onClick={() => {
              setText(server.current);
              setSeen(server.current);
              setTheirs(null);
              dropInvoiceNote(invoiceId);
              focusBox();
              if (theirs === null || !changed) onClose?.();
            }}
          >
            {!changed ? "Close" : theirs !== null ? "Keep theirs" : "Cancel"}
          </Button>
        </div>
      )}
    </div>
  );
}

/** The note in the invoices list: two lines, then More; the same box opens in the row, never the invoice. */
export function InvoiceNoteCell({ inv, card }: { inv: Invoice; card?: boolean }) {
  const [open, setOpen] = React.useState(false);
  const latest = inv.staffNote ?? "";
  React.useEffect(() => dropLandedNote(inv.id, latest), [inv.id, latest]);
  const used = React.useRef(false); // closing the box hands focus back to the button that opened it
  if (open)
    return (
      <div className="relative z-10 min-w-[14rem]" onClick={(e) => e.stopPropagation()}>
        <InvoiceNote invoiceId={inv.id} note={inv.staffNote} onClose={() => setOpen(false)} />
      </div>
    );
  const typed = heldInvoiceNote(inv.id)?.note; // before a tab, a sort or a search took the row away
  const kept = typed?.trim() === latest ? undefined : typed;
  const long = /(.*\n){2}|.{80}/.test(inv.staffNote ?? "");
  const word = kept ? "Edit" : long ? "More" : inv.staffNote ? "Edit" : "Add note";
  return (
    <div className="text-sm text-navy">
      {inv.staffNote && (
        <p className="line-clamp-2 whitespace-pre-line break-words">{inv.staffNote}</p>
      )}
      {kept !== undefined && (
        <p className="line-clamp-2 whitespace-pre-line break-words text-danger">
          Not saved yet: {kept || "note removed"}
        </p>
      )}
      <button
        autoFocus={used.current}
        type="button"
        aria-expanded={false}
        aria-label={`${word}, private note on ${inv.invoiceNumber}`}
        onClick={(e) => {
          e.stopPropagation();
          used.current = true;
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
