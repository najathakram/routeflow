import * as React from "react";
import Link from "next/link";
import { ChevronLeft } from "lucide-react";
import { PlanFacts } from "./PlanFacts";
import { SECTIONS, sectionSentence } from "./section-model";
import type { SetupFacts, SetupSectionKey } from "./types";

/** One section's title, its one sentence, and what it holds. The title takes focus when a section is picked. */
export const SectionPane = React.forwardRef<
  HTMLHeadingElement,
  {
    section: SetupSectionKey;
    tenantId: string;
    tenantName: string;
    facts: SetupFacts;
    stagedCount: number;
    onBack: () => void;
  }
>(function SectionPane({ section, tenantId, tenantName, facts, stagedCount, onBack }, titleRef) {
  const title = SECTIONS.find((s) => s.key === section)?.title ?? "";
  const headingId = `su-title-${section}`;
  return (
    <section className="su-content" aria-labelledby={headingId}>
      <div className="su-head">
        <button type="button" className="su-back" aria-label="Back to Setup" onClick={onBack}>
          <ChevronLeft className="su-ic" aria-hidden />
          Setup
        </button>
        <h2 id={headingId} ref={titleRef} tabIndex={-1} className="su-title">
          {title}
        </h2>
      </div>
      <p className="su-lead">{sectionSentence(section, tenantName)}</p>
      {section === "plan" ? (
        <PlanFacts
          tenantId={tenantId}
          tenantName={tenantName}
          facts={facts}
          stagedCount={stagedCount}
        />
      ) : (
        <Link className="su-lnk admin-tap-text" href={`/admin/tenants/${tenantId}?tab=features`}>
          Open the Features tab to change this
        </Link>
      )}
    </section>
  );
});
