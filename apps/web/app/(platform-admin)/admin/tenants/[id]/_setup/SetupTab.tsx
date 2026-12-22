"use client";

import * as React from "react";
import "./setup.css";
import { Find } from "./Find";
import { matchesQuery } from "./find-model";
import { FindResults, type RowActions } from "./FeaturesSection";
import { SectionList } from "./SectionList";
import { SectionPane } from "./SectionPane";
import { SetupFailed, SetupLoading } from "./SetupStates";
import { SetupStrip } from "./SetupStrip";
import { SavedToast } from "./SavedToast";
import { useLeaveGuard } from "./leave-guard";
import { ReviewSheet } from "./ReviewSheet";
import { UnsavedBar } from "./UnsavedBar";
import { SetupSection } from "../_features/SetupSection";
import { undoFeatureChanges } from "@/lib/platform-admin/feature-changes";
import type { Saved } from "./review-api";
import { buildRows, type RowFilter } from "./feature-rows";
import { needsAnswer, stagedSentence, type EndChoice, type Staged } from "./stage";
import { loadSetup } from "./setup-data";
import { buildFacts } from "./setup-facts";
import type { SetupSectionKey, SetupSnapshot, SetupTenant } from "./types";

/**
 * Setup (W-1954 A2a): the read-only shell, reached by `?tab=setup` only. A summary strip, then two columns: the three
 * sections and the one open section. It reads the business once and writes nothing; rows, switches and the review
 * come in later slices. On a phone the section list is the home screen.
 */
export function SetupTab({
  tenantId,
  tenantName,
  planKey,
  trialEndsAt,
  initialSection = "plan",
  onDirty,
  leaveTry = 0,
}: SetupTenant & {
  initialSection?: SetupSectionKey;
  /** How many changes are staged; the page refuses a tab change while this is above 0. */
  onDirty?: (count: number) => void;
  /** Bumps each time the page refused to leave. */
  leaveTry?: number;
}) {
  const [snapshot, setSnapshot] = React.useState<SetupSnapshot | null>(null);
  const [failed, setFailed] = React.useState(false);
  const [attempt, setAttempt] = React.useState(0);
  const [section, setSection] = React.useState<SetupSectionKey>(initialSection);
  const [view, setView] = React.useState<"home" | "sec">(
    initialSection === "plan" ? "home" : "sec",
  );
  const titleRef = React.useRef<HTMLHeadingElement>(null);
  const navRef = React.useRef<HTMLDivElement>(null);
  const moved = React.useRef(false);
  const findRef = React.useRef<HTMLInputElement>(null);
  const putBackRef = React.useRef<HTMLButtonElement>(null);
  const rootRef = React.useRef<HTMLDivElement>(null);
  const [query, setQuery] = React.useState("");
  const [filter, setFilter] = React.useState<RowFilter>("all");
  const [staged, setStaged] = React.useState<Record<string, Staged>>({});
  const [discarded, setDiscarded] = React.useState<Record<string, Staged> | null>(null);
  const [said, setSaid] = React.useState("");
  // What a mode write ended in: said on screen, because the row it came from may have moved.
  const [result, setResult] = React.useState<{ key: string; text: string } | null>(null);
  const [reviewing, setReviewing] = React.useState(false);
  // Each opening is a new review: the sheet starts with no chip, no tick and no notice from the one before.
  const [reviewId, setReviewId] = React.useState(0);
  const [toast, setToast] = React.useState<{
    text: string;
    undo: { id: string; text: string } | null;
    busy: boolean;
  } | null>(null);
  const [leaveNote, setLeaveNote] = React.useState("");
  // Bumped when a business profile changed this business: the setup summary and the rows are read again.
  const [profileVersion, setProfileVersion] = React.useState(0);
  const lastRemoved = React.useRef<string | null>(null);
  const [now, setNow] = React.useState(() => new Date());
  const rows = React.useMemo(() => (snapshot ? buildRows(snapshot) : []), [snapshot]);

  // Discard removes the bar the keyboard was on: focus lands on Put Back, and after Put Back on the first staged switch.
  const hasDiscarded = discarded !== null;
  const hadDiscarded = React.useRef(false);
  React.useEffect(() => {
    if (hasDiscarded) putBackRef.current?.focus();
    else if (hadDiscarded.current) {
      rootRef.current?.querySelector<HTMLElement>("[data-staged] [role=switch]")?.focus();
    }
    hadDiscarded.current = hasDiscarded;
  }, [hasDiscarded]);

  // Focus stays with the row that was written, or with what now holds it.
  React.useEffect(() => {
    if (!result) return;
    const row = rootRef.current?.querySelector<HTMLElement>(`[data-key="${result.key}"]`);
    (
      row?.closest("details")?.querySelector<HTMLElement>("summary") ??
      row?.querySelector<HTMLElement>(".su-name") ??
      titleRef.current
    )?.focus();
  }, [result]);

  // The leave guard: a reload, a closed tab, a sidebar link, Back or a tab change cannot drop staged changes without a word.
  const stagedCount = Object.keys(staged).length;
  React.useEffect(() => {
    onDirty?.(stagedCount);
  }, [stagedCount, onDirty]);
  useLeaveGuard(stagedCount > 0, () =>
    setLeaveNote(
      `Save or discard your ${stagedCount} ${stagedCount === 1 ? "change" : "changes"} first.`,
    ),
  );
  React.useEffect(() => {
    if (leaveTry > 0) {
      setLeaveNote(
        `Save or discard your ${stagedCount} ${stagedCount === 1 ? "change" : "changes"} first.`,
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leaveTry]);
  React.useEffect(() => {
    if (stagedCount === 0) setLeaveNote("");
  }, [stagedCount]);

  // Ctrl K (or Cmd K) focuses Find from anywhere in the tab.
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        findRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  // A silent re-read: after a save, an undo or a conflict the rows and totals are read again, the page stays up.
  const reload = React.useCallback(async () => {
    try {
      const next = await loadSetup(tenantId);
      setNow(new Date());
      setSnapshot(next);
    } catch {
      setFailed(true);
    }
  }, [tenantId]);

  React.useEffect(() => {
    let live = true;
    setSnapshot(null);
    setFailed(false);
    loadSetup(tenantId).then(
      (s) => {
        if (!live) return;
        setNow(new Date());
        setSnapshot(s);
      },
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [tenantId, attempt]);

  // Focus follows a pick (the title) and a way back (the section it came from); never on first paint.
  React.useEffect(() => {
    if (!moved.current) return;
    if (view === "sec") titleRef.current?.focus();
    else navRef.current?.querySelector<HTMLElement>("[aria-current=page]")?.focus();
  }, [section, view]);

  if (failed) {
    return <SetupFailed tenantName={tenantName} onRetry={() => setAttempt((n) => n + 1)} />;
  }
  if (!snapshot) return <SetupLoading />;

  const facts = buildFacts(snapshot, { planKey, trialEndsAt }, now);
  const stagedKeys = Object.keys(staged);
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const needAnswer = stagedKeys.filter((k) => needsAnswer(byKey.get(k)!, staged[k])).length;
  const flip = (key: string) => {
    const row = byKey.get(key);
    if (!row) return;
    setDiscarded(null);
    setToast(null); // staging starts: the toast of the last save gets out of the way
    // the row stays in view above the bar that appears
    setTimeout(
      () =>
        rootRef.current
          ?.querySelector<HTMLElement>(`[data-key="${key}"]`)
          ?.scrollIntoView?.({ block: "nearest" }),
      0,
    );
    setStaged((cur) => {
      const next = { ...cur };
      // flipping a staged row back to what it was unstages it
      if (next[key]) delete next[key];
      else next[key] = { to: !row.served };
      return next;
    });
  };
  const setEnd = (key: string, end: EndChoice | undefined) =>
    setStaged((cur) => ({ ...cur, [key]: { ...cur[key], end } }));
  const discard = () => {
    setResult(null);
    setDiscarded(staged);
    setSaid(`Discarded ${stagedKeys.length} ${stagedKeys.length === 1 ? "change" : "changes"}.`);
    setStaged({});
  };
  const putBack = () => {
    if (discarded) setStaged(discarded);
    setDiscarded(null);
    setSaid("");
  };
  const openPlan = () => pick("plan");
  // Taking a change out of the review. The last one out closes it, says so, and sends focus to that row's switch.
  const removeFromReview = (key: string) => {
    lastRemoved.current = key;
    flip(key);
    if (stagedKeys.length === 1) {
      setReviewing(false);
      setSaid("No changes left.");
    }
  };
  const returnFocus = () => {
    const root = rootRef.current;
    const k = lastRemoved.current;
    lastRemoved.current = null;
    const target =
      (stagedKeys.length > 0 ? root?.querySelector<HTMLElement>("[data-review]") : null) ??
      (k ? root?.querySelector<HTMLElement>(`[data-key="${k}"] [role=switch]`) : null) ??
      titleRef.current;
    target?.focus();
  };
  const onSaved = (saved: Saved, count: number) => {
    // what an Undo would put back, said before the re-read changes the rows
    const only = stagedKeys.length === 1 ? byKey.get(stagedKeys[0]) : undefined;
    const back = only
      ? `${only.label} is back ${only.served ? "on" : "off"}.`
      : `${count} changes.`;
    setToast({
      text: `Saved ${count} ${count === 1 ? "change" : "changes"}.`,
      undo: { id: saved.changeSetId, text: `Undone: ${back}` },
      busy: false,
    });
    setStaged({});
    setReviewing(false);
    void reload();
  };
  const undo = async () => {
    if (!toast?.undo) return;
    const { id, text } = toast.undo;
    setToast({ ...toast, busy: true });
    try {
      await undoFeatureChanges(tenantId, id, "Undone right after saving");
      setToast({ text, undo: null, busy: false });
      void reload();
    } catch {
      setToast({
        text: "Couldn't undo: the business changed since. Find it in History.",
        undo: null,
        busy: false,
      });
    }
  };
  // Enter in Find goes to the first match (its name takes focus); with none the results say so, out loud too.
  const enterFind = () => {
    const first = rows.find((r) => matchesQuery(r, query));
    if (!first) {
      setSaid(`No setting matches "${query.trim()}".`);
      return;
    }
    setSaid("");
    rootRef.current?.querySelector<HTMLElement>(`[data-key="${first.key}"] .su-name`)?.focus();
  };
  // "Set it" on a feature row: the setting's own row opens and takes focus, wherever it is listed.
  const goTo = (key: string) => {
    setQuery("");
    setFilter("all");
    setSection("features");
    setView("sec");
    setTimeout(() => {
      const row = rootRef.current?.querySelector<HTMLElement>(`[data-key="${key}"]`);
      const name = row?.querySelector<HTMLElement>(".su-name");
      if (!name) return;
      if (name.getAttribute("aria-expanded") === "false") name.click();
      row?.scrollIntoView?.({ block: "center" });
      name.focus();
    }, 0);
  };
  const actions: RowActions = {
    staged,
    tenantId,
    onModeChanged: async (key, text) => {
      setResult(null);
      await reload();
      if (text) setResult({ key, text });
    },
    tenantName,
    now,
    onFlip: (key) => {
      setResult(null);
      const row = byKey.get(key);
      if (row) {
        setSaid(staged[key] ? "" : stagedSentence(row, { to: !row.served }, tenantName, now));
      }
      flip(key);
    },
    onEnd: setEnd,
    onOpenPlan: openPlan,
    onGoTo: goTo,
  };
  const clearFind = () => {
    setQuery("");
    findRef.current?.focus();
  };
  const pick = (key: SetupSectionKey) => {
    moved.current = true;
    setSection(key);
    setView("sec");
  };
  const back = () => {
    moved.current = true;
    setView("home");
  };

  return (
    <div
      className="su"
      data-view={view}
      data-bar={stagedKeys.length > 0 ? "true" : undefined}
      data-find={query.trim() ? "true" : undefined}
      data-testid="setup-tab"
      ref={rootRef}
    >
      <SetupStrip
        tenantId={tenantId}
        tenantName={tenantName}
        facts={facts}
        onLeave={
          stagedKeys.length > 0
            ? () =>
                setLeaveNote(
                  `Save or discard your ${stagedKeys.length} ${stagedKeys.length === 1 ? "change" : "changes"} first.`,
                )
            : undefined
        }
      />
      <div className="su-cols">
        <aside className="su-secs" aria-label="Setup sections" ref={navRef}>
          <Find
            ref={findRef}
            value={query}
            onChange={setQuery}
            onCancel={clearFind}
            onEnter={enterFind}
          />
          <SectionList
            facts={facts}
            current={section}
            onPick={(key) => {
              setQuery("");
              pick(key);
            }}
            badges={{ features: stagedKeys.length }}
          />
        </aside>
        {query.trim() ? (
          <FindResults rows={rows} query={query} onClear={clearFind} actions={actions} />
        ) : (
          <SectionPane
            ref={titleRef}
            section={section}
            tenantId={tenantId}
            tenantName={tenantName}
            facts={facts}
            stagedCount={stagedKeys.length}
            onBack={back}
            rows={rows}
            filter={filter}
            onFilter={setFilter}
            actions={actions}
            settings={
              <SetupSection
                tenantId={tenantId}
                version={profileVersion}
                onApplied={() => {
                  setProfileVersion((v) => v + 1);
                  void reload();
                }}
              />
            }
          />
        )}
      </div>
      {leaveNote ? (
        <p role="status" className="su-notice">
          {leaveNote}
        </p>
      ) : null}
      {toast ? (
        <SavedToast
          text={toast.text}
          canUndo={!!toast.undo}
          busy={toast.busy}
          onUndo={undo}
          onDone={() => setToast(null)}
        />
      ) : null}
      <ReviewSheet
        key={reviewId}
        open={reviewing && stagedKeys.length > 0}
        tenantId={tenantId}
        tenantName={tenantName}
        expected={snapshot.inputsHash}
        rows={byKey}
        staged={staged}
        now={now}
        container={rootRef.current}
        eachMonth={facts.eachMonth}
        onClose={() => setReviewing(false)}
        onRemove={removeFromReview}
        onEnd={setEnd}
        onSaved={onSaved}
        onStale={() => void reload()}
        onReturnFocus={returnFocus}
      />
      <div role="status" className={discarded || result ? "su-discard" : "su-sr"}>
        {result?.text ?? said}
        {discarded ? (
          <button ref={putBackRef} type="button" className="su-lnk" onClick={putBack}>
            Put Back
          </button>
        ) : null}
      </div>
      <UnsavedBar
        count={stagedKeys.length}
        needAnswer={needAnswer}
        asks={stagedKeys
          .filter((k) => needsAnswer(byKey.get(k)!, staged[k]))
          .map((k) => byKey.get(k)!.label)}
        onDiscard={discard}
        onReview={() => {
          setReviewId((i) => i + 1);
          setReviewing(true);
        }}
      />
    </div>
  );
}
