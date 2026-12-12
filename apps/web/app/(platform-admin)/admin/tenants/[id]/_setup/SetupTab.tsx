"use client";

import * as React from "react";
import "./setup.css";
import { Find } from "./Find";
import { FindResults, type RowActions } from "./FeaturesSection";
import { SectionList } from "./SectionList";
import { SectionPane } from "./SectionPane";
import { SetupFailed, SetupLoading } from "./SetupStates";
import { SetupStrip } from "./SetupStrip";
import { UnsavedBar } from "./UnsavedBar";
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
export function SetupTab({ tenantId, tenantName, planKey, trialEndsAt }: SetupTenant) {
  const [snapshot, setSnapshot] = React.useState<SetupSnapshot | null>(null);
  const [failed, setFailed] = React.useState(false);
  const [attempt, setAttempt] = React.useState(0);
  const [section, setSection] = React.useState<SetupSectionKey>("plan");
  const [view, setView] = React.useState<"home" | "sec">("home");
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
  const actions: RowActions = {
    staged,
    tenantName,
    now,
    onFlip: (key) => {
      const row = byKey.get(key);
      if (row) {
        setSaid(staged[key] ? "" : stagedSentence(row, { to: !row.served }, tenantName, now));
      }
      flip(key);
    },
    onEnd: setEnd,
    onOpenPlan: openPlan,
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
      data-testid="setup-tab"
      ref={rootRef}
    >
      <SetupStrip tenantId={tenantId} tenantName={tenantName} facts={facts} />
      <div className="su-cols">
        <aside className="su-secs" aria-label="Setup sections" ref={navRef}>
          <Find ref={findRef} value={query} onChange={setQuery} />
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
          />
        )}
      </div>
      <div role="status" className={discarded ? "su-discard" : "su-sr"}>
        {said}
        {discarded ? (
          <button ref={putBackRef} type="button" className="su-lnk" onClick={putBack}>
            Put Back
          </button>
        ) : null}
      </div>
      <UnsavedBar count={stagedKeys.length} needAnswer={needAnswer} onDiscard={discard} />
    </div>
  );
}
