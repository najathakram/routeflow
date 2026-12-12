import * as React from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { API_ERROR_CODES } from "@routeflow/types";
import type { RowModel } from "./feature-rows";
import { dryRun, refusedBy, save, type DryRun, type Saved } from "./review-api";
import {
  REASON_CHIPS,
  conflictSentence,
  missingFor,
  reasonOf,
  refusalSentence,
  tickWords,
  toChanges,
} from "./review-model";
import {
  END_CHOICES,
  endDate,
  needsAnswer,
  stagedSentence,
  type EndChoice,
  type Staged,
} from "./stage";

interface Props {
  open: boolean;
  tenantId: string;
  tenantName: string;
  /** The hash the page read; a save sends it back. Changes when the page re-reads after a conflict. */
  expected: string | null;
  rows: ReadonlyMap<string, RowModel>;
  staged: Record<string, Staged>;
  now: Date;
  /** The portal's home: inside the page, so the Setup tokens reach the sheet. */
  container: HTMLElement | null;
  /** What the server bills each month now (printed as sent), to show it moved after a conflict. */
  eachMonth: string | null;
  onClose: () => void;
  onRemove: (key: string) => void;
  /** The unanswered "free until" choice is asked in the sheet itself; the answer goes to the page's staged change. */
  onEnd: (key: string, end: EndChoice | undefined) => void;
  onSaved: (saved: Saved, count: number) => void;
  /** Another save or an end date changed the business: the page re-reads and sends a new `expected`. */
  onStale: () => void;
  /** Focus goes where the keyboard was: the bar's Review button, the row of the last change out, or the title. */
  onReturnFocus: () => void;
}

type Check = { s: "checking" } | { s: "failed" } | { s: "refused" } | { s: "ready"; run: DryRun };

/**
 * The review: one sheet (right at 1024 and wider, bottom below). What changes, each change with a way out, then one
 * reason (a chip is enough) and the confirm the server asked for, with Save in a foot that is always in view.
 */
export function ReviewSheet(p: Props) {
  const { rows, staged, tenantName, now } = p;
  const keys = Object.keys(staged);
  const changes = React.useMemo(() => toChanges(rows, staged, now), [rows, staged, now]);
  const [check, setCheck] = React.useState<Check>({ s: "checking" });
  const [chip, setChip] = React.useState<string | null>(null);
  const [more, setMore] = React.useState("");
  const [ticked, setTicked] = React.useState(false);
  const [typed, setTyped] = React.useState("");
  const [notice, setNotice] = React.useState("");
  const [refusal, setRefusal] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  const [conflicted, setConflicted] = React.useState(false);
  const [attempt, setAttempt] = React.useState(0);
  const eachAtOpen = React.useRef(p.eachMonth);
  // a second click while a save is in flight sends nothing (state is a render late; the ref is not)
  const inFlight = React.useRef(false);
  const titleRef = React.useRef<HTMLHeadingElement>(null);
  const reasonRef = React.useRef<HTMLDivElement>(null);
  const reason = reasonOf(chip, more);
  const unanswered = keys.filter((k) => {
    const r = rows.get(k);
    return r ? needsAnswer(r, staged[k]) : false;
  });
  const askRef = React.useRef<HTMLDivElement>(null);
  // Answering removes the choice that had focus: focus stays in the sheet, on the next unanswered choice or,
  // with none left, on the first reason chip.
  const askedBefore = React.useRef(unanswered.length);
  React.useEffect(() => {
    if (unanswered.length < askedBefore.current) {
      (askRef.current ?? reasonRef.current)?.querySelector("button")?.focus();
    }
    askedBefore.current = unanswered.length;
  }, [unanswered.length]);

  // Check the set when it opens, when it changes, and after a re-read: writes nothing.
  const { open, tenantId, expected, onStale } = p;
  const changesKey = JSON.stringify(changes);
  React.useEffect(() => {
    // A grant with no end date is not sent to be checked: the sheet asks for the end date first.
    if (!open || !expected || unanswered.length > 0) return;
    let live = true;
    setCheck({ s: "checking" });
    dryRun(tenantId, { expected, reason: "Preview", changes }).then(
      (run) => {
        if (!live) return;
        if (run.stale) {
          setNotice(conflictSentence({}, rows));
          setConflicted(true);
          onStale();
        } else setCheck({ s: "ready", run });
      },
      (e) => {
        if (!live) return;
        const r = refusedBy(e);
        const said = refusalSentence(r, rows);
        if (said) {
          setNotice(said);
          setCheck({ s: "refused" });
        } else if (r.code === API_ERROR_CODES.FEATURE_INPUTS_CHANGED) {
          setNotice(conflictSentence(r, rows));
          setConflicted(true);
          onStale();
        } else setCheck({ s: "failed" });
      },
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, tenantId, expected, changesKey, attempt]);

  // A changed set or a re-read starts the confirm over: a 409 clears the tick.
  React.useEffect(() => {
    setTicked(false);
    setRefusal("");
  }, [changesKey, expected]);
  // A changed set also ends a refusal that named the old set (the refused change may be the one just removed); the
  // dry run of the new set says again if it still applies. A conflict's notice stays: only `expected` moved then.
  React.useEffect(() => {
    setNotice("");
  }, [changesKey]);

  const confirm = check.s === "ready" ? check.run.confirm : "tick";
  const lost = check.s === "ready" ? check.run.lost : [];
  const missing = missingFor({ reason, confirm, ticked, typed, name: tenantName });

  async function onSave() {
    if (inFlight.current) return;
    if (unanswered.length > 0) {
      const names = unanswered.map((k) => rows.get(k)?.label ?? k).join(" and ");
      setRefusal(`Choose how long ${names} is free, then save.`);
      askRef.current?.querySelector("button")?.focus();
      return;
    }
    if (check.s === "refused") {
      // never a silent no-op: the refusal is said again at the button, where the person is looking
      setRefusal(notice || "The server refused these changes. Remove the one it names, then save.");
      return;
    }
    if (missing.length > 0 || check.s !== "ready") {
      setRefusal(
        check.s === "ready"
          ? `Add ${missing.join(" and ")}, then save.`
          : "These changes are not checked yet. Wait a moment, then save.",
      );
      (missing[0] === "a reason" ? reasonRef.current : null)?.querySelector("button")?.focus();
      return;
    }
    inFlight.current = true;
    setSaving(true);
    setRefusal("");
    try {
      const saved = await save(tenantId, { expected: p.expected!, reason, changes });
      p.onSaved(saved, changes.length);
    } catch (e) {
      const r = refusedBy(e);
      const said = refusalSentence(r, rows);
      if (said) setNotice(said);
      else if (r.code === API_ERROR_CODES.FEATURE_INPUTS_CHANGED) {
        setNotice(conflictSentence(r, rows));
        setConflicted(true);
        setTicked(false); // a 409 clears the tick: the page it was given for is gone
        p.onStale();
      } else setNotice("Couldn't save. Nothing was changed. Try again in a minute.");
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  const n = changes.length;
  const noun = n === 1 ? "Change" : "Changes";
  const moved =
    conflicted && eachAtOpen.current !== p.eachMonth && p.eachMonth
      ? ` Each month was ${eachAtOpen.current ?? "not set"}, now ${p.eachMonth}.`
      : "";
  return (
    <Dialog.Root open={p.open} onOpenChange={(o) => !o && p.onClose()}>
      <Dialog.Portal container={p.container}>
        <Dialog.Overlay className="su-ov" />
        <Dialog.Content
          className="su-sheet"
          aria-describedby="su-rv-desc"
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            p.onReturnFocus();
          }}
          onOpenAutoFocus={(e) => {
            // no text field takes focus on open: the title does
            e.preventDefault();
            titleRef.current?.focus();
          }}
        >
          <div className="su-rv-head">
            <Dialog.Title ref={titleRef} tabIndex={-1} className="su-title">
              Your changes · not saved
            </Dialog.Title>
            <Dialog.Close className="su-x" aria-label="Close">
              <X className="su-ic" aria-hidden />
            </Dialog.Close>
          </div>
          <div className="su-rv-body">
            <p id="su-rv-desc" className="su-lead">
              Nothing is saved until you press Save.
            </p>
            <ul className="su-rv-list" aria-label="Changes">
              {keys.map((k) => {
                const row = rows.get(k);
                if (!row) return null;
                return (
                  <li key={k}>
                    <span>{stagedSentence(row, staged[k], tenantName, now)}</span>

                    <button
                      type="button"
                      className="su-x"
                      aria-label={`Remove change: ${row.label}`}
                      onClick={() => p.onRemove(k)}
                    >
                      <X className="su-ic" aria-hidden />
                    </button>
                    {needsAnswer(row, staged[k]) ? (
                      <div
                        ref={k === unanswered[0] ? askRef : undefined}
                        role="group"
                        aria-label={`Give ${row.label} free until`}
                        className="su-ends"
                      >
                        {END_CHOICES.map((c) => (
                          <button
                            key={String(c)}
                            type="button"
                            className="su-end"
                            aria-pressed={false}
                            onClick={() => p.onEnd(k, c)}
                          >
                            {c === "none" ? "No end date" : `${c} days`}
                            <small>
                              {c === "none"
                                ? "free until someone turns it off"
                                : `until ${endDate(c, now)}`}
                            </small>
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
            {/* the notice slot is always here, so a server answer never moves what is below it */}
            <div role="status" className={notice ? "su-notice" : "su-slot"}>
              {notice
                ? `${notice}${moved}`
                : check.s === "checking" && unanswered.length === 0
                  ? "Checking…"
                  : ""}
              {check.s === "failed" ? (
                <>
                  {"Couldn't check these changes. "}
                  <button type="button" className="su-lnk" onClick={() => setAttempt((a) => a + 1)}>
                    Try Again
                  </button>
                </>
              ) : null}
            </div>
            <div ref={reasonRef} role="group" aria-label="Why are you making this change?">
              <p className="su-rv-q">Why are you making this change?</p>
              <div className="su-chips">
                {REASON_CHIPS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    className="su-fchip"
                    aria-pressed={chip === c}
                    onClick={() => setChip(chip === c ? null : c)}
                  >
                    {c}
                  </button>
                ))}
              </div>
              <label className="su-rv-more">
                <span>Add a few words (optional)</span>
                <input
                  type="text"
                  value={more}
                  maxLength={400}
                  onChange={(e) => setMore(e.target.value)}
                />
              </label>
            </div>
          </div>
          <div className="su-rv-foot">
            {confirm === "tick" ? (
              <label className="su-rv-tick">
                <input
                  type="checkbox"
                  checked={ticked}
                  onChange={(e) => setTicked(e.target.checked)}
                />
                <span>{tickWords({ rows, staged, lost, tenantName, now })}</span>
              </label>
            ) : null}
            {confirm === "typed" ? (
              <label className="su-rv-more">
                <span>{`Type ${tenantName} to confirm`}</span>
                <input type="text" value={typed} onChange={(e) => setTyped(e.target.value)} />
              </label>
            ) : null}
            <div role="alert" className={refusal ? "su-notice" : "su-slot"}>
              {refusal}
            </div>
            <button type="button" className="su-btn su-primary" aria-busy={saving} onClick={onSave}>
              {saving ? "Saving…" : `${conflicted ? "Save My" : "Save"} ${n} ${noun}`}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
