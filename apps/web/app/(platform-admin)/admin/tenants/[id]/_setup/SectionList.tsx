import * as React from "react";
import { ChevronRight, CreditCard, Puzzle, SlidersHorizontal } from "lucide-react";
import { SECTIONS } from "./section-model";
import type { SetupFacts, SetupSectionKey } from "./types";

const ICONS: Record<SetupSectionKey, React.ComponentType<{ className?: string }>> = {
  plan: CreditCard,
  features: Puzzle,
  settings: SlidersHorizontal,
};

function valueOf(key: SetupSectionKey, facts: SetupFacts): string | null {
  if (key === "plan") return facts.planValue;
  if (key === "features") return `${facts.featuresOn} of ${facts.featuresTotal} on`;
  return facts.settingsValue;
}

/** The three sections with their live values. On a phone this is the home screen (the chevron shows). */
export function SectionList({
  facts,
  current,
  onPick,
  badges = {},
}: {
  facts: SetupFacts;
  current: SetupSectionKey;
  onPick: (key: SetupSectionKey) => void;
  /** Unsaved changes per section: only the section a staged control lives in gets a badge. */
  badges?: Partial<Record<SetupSectionKey, number>>;
}) {
  return (
    <nav className="su-seclist" aria-label="Sections">
      {SECTIONS.map(({ key, title }) => {
        const Icon = ICONS[key];
        const value = valueOf(key, facts);
        return (
          <button
            key={key}
            type="button"
            className="su-sec"
            aria-current={current === key ? "page" : undefined}
            onClick={() => onPick(key)}
          >
            <Icon className="su-ic" aria-hidden />
            <span className="su-sec-n">{title}</span>
            <ChevronRight className="su-chev" aria-hidden />
            {value ? <span className="su-sec-v">{value}</span> : null}
            {badges[key] ? (
              <span className="su-badge" role="img" aria-label={`${badges[key]} not saved`}>
                {badges[key]}
              </span>
            ) : null}
          </button>
        );
      })}
    </nav>
  );
}
