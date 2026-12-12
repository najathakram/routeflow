"use client";

import * as React from "react";
import "./setup.css";
import { SectionList } from "./SectionList";
import { SectionPane } from "./SectionPane";
import { SetupFailed, SetupLoading } from "./SetupStates";
import { SetupStrip } from "./SetupStrip";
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

  React.useEffect(() => {
    let live = true;
    setSnapshot(null);
    setFailed(false);
    loadSetup(tenantId).then(
      (s) => live && setSnapshot(s),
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

  const facts = buildFacts(snapshot, { planKey, trialEndsAt }, new Date());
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
    <div className="su" data-view={view} data-testid="setup-tab">
      <SetupStrip tenantId={tenantId} tenantName={tenantName} facts={facts} />
      <div className="su-cols">
        <aside className="su-secs" aria-label="Setup sections" ref={navRef}>
          <SectionList facts={facts} current={section} onPick={pick} />
        </aside>
        <SectionPane
          ref={titleRef}
          section={section}
          tenantId={tenantId}
          tenantName={tenantName}
          facts={facts}
          stagedCount={0}
          onBack={back}
        />
      </div>
    </div>
  );
}
