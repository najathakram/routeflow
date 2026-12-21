"use client";

import * as React from "react";
import { Button, useToast } from "@routeflow/ui/web";
import type { CollectionEntryKindValue } from "@routeflow/types/api/enums";
import type { FollowUpRow } from "@routeflow/types/api/follow-up";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { useBringBack, useFollowUpAnswer } from "@/lib/api/follow-up";
import { fmtCalendarDateWithWeekday } from "@/lib/formatting";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { WriteButton } from "@/lib/read-only-gate";
import { AnchoredPopover } from "@/components/AnchoredPopover";
import { useBelowBreakpoint } from "@/lib/hooks/useBelowBreakpoint";

/** W-2355: the server's cap on a hold (MAX_SNOOZE_DAYS). */
const MAX_HOLD_DAYS = 90;
const PRESETS = [
  { label: "Tomorrow", days: 1 },
  { label: "In 3 days", days: 3 },
  { label: "Next week", days: 7 },
] as const;
const NO_DATE = "none";
const PICK = "pick";
const dayName = (d: string) => fmtCalendarDateWithWeekday(d, "short");

/** A calendar day (YYYY-MM-DD) plus n days. */
function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** Undo for a hold: a second tap or a stale tab is a no-op on the server, so the words stay true either way. */
function useUndoHold() {
  const { toast } = useToast();
  const bring = useBringBack();
  return (invoiceId: string) =>
    bring
      .mutateAsync(invoiceId)
      .then((r) =>
        toast({
          title: r?.broughtBack === false ? "Nothing to undo." : "Back on the list.",
          variant: "success",
        }),
      )
      .catch((err) =>
        ownedErrorToast(toast, err, () => ({
          title: genericToastCopy(err, "Nothing was changed. The list is updated."),
          variant: "error",
        })),
      );
}

/** The one open sheet, as the view's other Answer menus see it. */
export interface OpenSheet {
  invoiceNumber: string | null;
  hasNote: () => boolean;
  focusNote: () => void;
  close: () => void;
}

/**
 * W-2355: the small sheet behind Review later and Not received. Its title is the menu choice plus the invoice; the
 * question above the dates ("Review this again on" / "Check again on") is the radio group's legend. Not received may
 * keep the row on the list with no date. The server holds the row until the chosen tenant day.
 */
export function FollowUpLaterSheet({
  invoiceId,
  invoiceNumber,
  outcome,
  tenantDay,
  anchorRef,
  slot,
  onClose,
}: {
  invoiceId: string;
  invoiceNumber: string | null;
  outcome: "REVIEW_LATER" | "NOT_RECEIVED";
  tenantDay: string | undefined;
  /** The Answer button: from md up the sheet is a shared popover beside it; below md it is pinned to the bottom. */
  anchorRef?: React.RefObject<HTMLElement | null>;
  /** The view's single open-sheet ref: set while mounted, cleared only if it still points here. */
  slot?: React.MutableRefObject<OpenSheet | null>;
  onClose: () => void;
}) {
  const { toast } = useToast();
  const answer = useFollowUpAnswer();
  const undo = useUndoHold();
  const later = outcome === "REVIEW_LATER";
  const [choice, setChoice] = React.useState(later ? "1" : NO_DATE);
  const [picked, setPicked] = React.useState("");
  const [note, setNote] = React.useState("");
  const headingRef = React.useRef<HTMLHeadingElement>(null);
  const noteRef = React.useRef<HTMLTextAreaElement>(null);
  const live = React.useRef({ note, onClose });
  live.current = { note, onClose };
  React.useEffect(() => {
    if (!slot) return;
    const me: OpenSheet = {
      invoiceNumber,
      hasNote: () => live.current.note.trim() !== "",
      focusNote: () => noteRef.current?.focus(),
      close: () => live.current.onClose(),
    };
    slot.current = me;
    return () => {
      if (slot.current === me) slot.current = null;
    };
  }, [slot, invoiceNumber]);
  const phone = useBelowBreakpoint("md");
  const anchor = anchorRef?.current ?? null;
  const asPopover = !phone && anchor !== null;
  // From md up the shared popover focuses itself once placed; on a phone the heading takes focus.
  React.useEffect(() => {
    if (!asPopover) headingRef.current?.focus();
  }, [asPopover]);
  // A tap outside must not throw away a typed note: only Escape closes the popover.
  const onPopoverClose = React.useCallback(
    (reason?: "escape" | "outside") => {
      if (reason === "escape") onClose();
    },
    [onClose],
  );
  const backOn =
    choice === NO_DATE
      ? undefined
      : choice === PICK
        ? picked
        : tenantDay && addDays(tenantDay, +choice);
  const options: { value: string; text: string }[] = [
    ...(later ? [] : [{ value: NO_DATE, text: "No date, keep it on the list" }]),
    ...PRESETS.map((p) => ({
      value: String(p.days),
      text: `${p.label}${tenantDay ? ` (${dayName(addDays(tenantDay, p.days))})` : ""}`,
    })),
    { value: PICK, text: "Pick a date" },
  ];
  const question = later ? "Review this again on" : "Check again on";
  const title = `${later ? "Review later" : "Not received"} · ${invoiceNumber ?? "invoice"}`;
  const form = (
    <form
      {...(asPopover
        ? { className: "space-y-2 text-left text-sm text-navy" }
        : {
            role: "dialog",
            "aria-labelledby": `later-title-${invoiceId}`,
            className:
              "fixed inset-x-3 bottom-3 z-[200] max-h-[calc(100dvh-1.5rem)] space-y-2 overflow-y-auto rounded border border-surface-border bg-white p-3 text-left text-sm text-navy shadow-md",
          })}
      onKeyDown={(e) => e.key === "Escape" && onClose()}
      onSubmit={(e) => {
        e.preventDefault();
        if (choice !== NO_DATE && !backOn) return;
        answer.mutate(
          {
            invoiceId,
            outcome,
            ...(backOn ? { backOn } : {}),
            ...(note.trim() ? { note: note.trim() } : {}),
          },
          {
            onSuccess: () => {
              onClose();
              toast(
                backOn
                  ? {
                      title: `Hidden until ${dayName(backOn)}.`,
                      variant: "success",
                      action: { label: "Undo", onClick: () => void undo(invoiceId) },
                    }
                  : { title: "Saved: not received.", variant: "success" },
              );
            },
            onError: (err) =>
              ownedErrorToast(toast, err, () => ({
                title: genericToastCopy(err, "Nothing was saved. The list is updated: try again."),
                variant: "error",
              })),
          },
        );
      }}
    >
      <h3 id={`later-title-${invoiceId}`} ref={headingRef} tabIndex={-1} className="font-semibold">
        {title}
      </h3>
      <fieldset className="min-w-0 space-y-2">
        <legend>{question}</legend>
        {options.map((o) => (
          <label key={o.value} className="flex min-h-9 items-center gap-2 max-md:min-h-11">
            <input
              type="radio"
              name={`later-${invoiceId}`}
              value={o.value}
              checked={choice === o.value}
              onChange={() => setChoice(o.value)}
            />
            {o.text}
          </label>
        ))}
      </fieldset>
      {choice === PICK && tenantDay && (
        <input
          type="date"
          aria-label="Date"
          required
          min={addDays(tenantDay, 1)}
          max={addDays(tenantDay, MAX_HOLD_DAYS)}
          value={picked}
          onChange={(e) => setPicked(e.target.value)}
          className="block h-9 w-40 rounded border border-surface-border px-2 text-sm"
        />
      )}
      <label className="block text-xs">
        Note
        <textarea
          ref={noteRef}
          maxLength={1000}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          className="block w-full rounded border border-surface-border px-2 py-1 text-sm"
        />
      </label>
      <div className="flex flex-wrap gap-2">
        <Button
          type="submit"
          size="sm"
          disabled={answer.isPending || (choice !== NO_DATE && !backOn)}
          className="max-md:min-h-11 max-md:w-full"
        >
          {backOn ? "Hide until then" : "Save"}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onClose}
          className="max-md:min-h-11 max-md:w-full"
        >
          Cancel
        </Button>
      </div>
    </form>
  );
  return asPopover && anchor ? (
    <AnchoredPopover anchor={anchor} onClose={onPopoverClose} label={title} width={288}>
      {form}
    </AnchoredPopover>
  ) : (
    form
  );
}

const KIND_WORD: Record<CollectionEntryKindValue, string> = {
  ANSWER: "Answer",
  SNOOZE_CLEARED: "Answer",
  REMINDER_SENT: "Answer",
  CONTACT: "Contact",
  PROMISE: "Promise",
  PROMISE_CLEARED: "Answer",
  DISPUTE_OPENED: "Dispute",
  DISPUTE_RESOLVED: "Dispute",
  COLLECTOR_ASSIGNED: "Answer",
  STATEMENT_SENT: "Answer",
};
const ANSWER_WORD: Record<string, string> = {
  NOT_RECEIVED: "Not received",
  REVIEW_LATER: "Review later",
};

/** W-2355: the muted "Checked 12 Dec by Sam · Not received" line. A row back from a hold reads "Back for review" (the payload carries no day to name). */
export function CheckedLine({
  lastReview,
  backToday,
}: {
  lastReview: FollowUpRow["lastReview"];
  backToday: boolean;
}) {
  const text = backToday
    ? "Back for review"
    : lastReview &&
      `Checked ${new Date(`${lastReview.on}T00:00:00Z`).toLocaleDateString("en-GB", {
        timeZone: "UTC",
        day: "numeric",
        month: "short",
      })} by ${lastReview.by ?? "RouteFlow support"} · ${
        (lastReview.kind === "ANSWER" && lastReview.outcome && ANSWER_WORD[lastReview.outcome]) ||
        KIND_WORD[lastReview.kind]
      }`;
  return text ? <div className="text-xs text-navy/70 max-md:truncate">{text}</div> : null;
}

/** W-2355: a Later row's return day. */
export function LaterLine({ snooze }: { snooze: FollowUpRow["snooze"] }) {
  return snooze ? (
    <div className="text-xs text-navy/70">{`Back on ${dayName(snooze.backOn)}`}</div>
  ) : null;
}

export function BringBackButton({
  invoiceId,
  invoiceNumber,
}: {
  invoiceId: string;
  invoiceNumber: string | null;
}) {
  const undo = useUndoHold();
  return (
    <WriteButton
      variant="secondary"
      size="sm"
      className="max-md:min-h-11"
      aria-label={`Bring back ${invoiceNumber ?? "invoice"} now`}
      onClick={() => void undo(invoiceId)}
    >
      Bring back now
    </WriteButton>
  );
}
