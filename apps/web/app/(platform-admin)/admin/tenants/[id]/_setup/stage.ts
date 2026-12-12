import { formatDate } from "./setup-facts";
import type { RowModel } from "./feature-rows";

/** How long a free grant lasts: 14 or 30 days, or no end. Undefined = not answered yet; nothing is preselected. */
export type EndChoice = 14 | 30 | "none";
export interface Staged {
  to: boolean;
  end?: EndChoice;
}
export const END_CHOICES: readonly EndChoice[] = [14, 30, "none"];
export const DAY_MS = 86_400_000;

export const endDate = (days: number, now: Date) =>
  formatDate(new Date(now.getTime() + days * DAY_MS).toISOString());

/** Turning on something the plan does not give is a free grant, and a grant must say when it ends. */
export const needsEnd = (row: RowModel, s: Staged | undefined): boolean =>
  !!s && s.to && !row.inPlan;

export const needsAnswer = (row: RowModel, s: Staged | undefined): boolean =>
  needsEnd(row, s) && s?.end === undefined;

/** The one sentence under a staged row. */
export function stagedSentence(row: RowModel, s: Staged, tenantName: string, now: Date): string {
  if (!s.to) {
    return `${tenantName} loses ${row.label} right away.${row.ifOff ? ` ${row.ifOff}` : ""}`;
  }
  if (row.inPlan) return `${row.label} comes back on.`;
  if (s.end === undefined) return `${tenantName} gets ${row.label} free.`;
  const until = s.end === "none" ? "" : ` until ${endDate(s.end, now)}`;
  return `${tenantName} gets ${row.label} free${until}.`;
}
