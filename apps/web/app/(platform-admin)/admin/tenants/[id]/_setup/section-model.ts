import type { SetupSectionKey } from "./types";

export interface SectionDef {
  key: SetupSectionKey;
  title: string;
}

/** The three sections, in the ruled order. Each control has one home (decision Q3). */
export const SECTIONS: readonly SectionDef[] = [
  { key: "plan", title: "Plan and price" },
  { key: "features", title: "Features" },
  { key: "settings", title: "Settings" },
];

/** One plain sentence under each section title (decision Q12). No banner, no "Got It". */
export function sectionSentence(key: SetupSectionKey, name: string): string {
  switch (key) {
    case "plan":
      return `What ${name} pays each month, and why.`;
    case "features":
      return `What ${name} can use. A switch changes it for this business only, and nothing changes until you save.`;
    case "settings":
      return `How ${name} works day to day.`;
  }
}
