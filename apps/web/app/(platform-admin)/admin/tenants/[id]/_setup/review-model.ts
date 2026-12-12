import {
  API_ERROR_CODES,
  type FeatureChangeConfirm,
  type FeatureChangeInput,
  type FeatureChangeLost,
  type FeatureInputsChangedCause,
} from "@routeflow/types";
import type { RowModel } from "./feature-rows";
import { DAY_MS, endDate, type Staged } from "./stage";

/** What the server's dry run says about confirming. The web only prints it; it never decides it (A1c). */
export type Confirm = FeatureChangeConfirm;
export type Lost = FeatureChangeLost;
/** A staged change as the server takes it. `expiresAt: null` is an explicit "no end date" (A1c). */
export type SetupChange = Omit<FeatureChangeInput, "expiresAt"> & { expiresAt?: string | null };

type Rows = ReadonlyMap<string, RowModel>;

/** One tap on a chip is a complete reason. None is ever preselected. */
export const REASON_CHIPS = [
  "Free trial",
  "Courtesy to the business",
  "Support request",
  "Fixing a mistake",
] as const;

export function reasonOf(chip: string | null, typed: string): string {
  const more = typed.trim();
  return [chip, more].filter(Boolean).join(": ");
}

/**
 * A flip is the one verb that does it: turning off a free grant (or turning on a plan feature that was denied) clears the
 * exception; anything else is a GRANT or a DENY. A grant outside the plan always says how it ends (a date or null).
 */
export function toChanges(rows: Rows, staged: Record<string, Staged>, now: Date): SetupChange[] {
  return Object.entries(staged).flatMap(([key, s]): SetupChange[] => {
    const row = rows.get(key);
    if (!row) return [];
    const base = { type: "override" as const, key };
    if (s.to ? row.override === "DENY" && row.inPlan : row.override === "GRANT" && !row.inPlan) {
      return [{ ...base, action: "CLEAR" }];
    }
    if (!s.to) return [{ ...base, action: "DENY" }];
    if (row.inPlan || s.end === undefined) return [{ ...base, action: "GRANT" }];
    const expiresAt =
      s.end === "none" ? null : new Date(now.getTime() + s.end * DAY_MS).toISOString();
    return [{ ...base, action: "GRANT", expiresAt }];
  });
}

export function missingFor(a: {
  reason: string;
  confirm: Confirm;
  ticked: boolean;
  typed: string;
  name: string;
}): string[] {
  const out: string[] = [];
  if (a.reason.trim().length < 3) out.push("a reason");
  if (a.confirm === "tick" && !a.ticked) out.push("the box that says you checked");
  if (a.confirm === "typed" && a.typed.trim().toLowerCase() !== a.name.trim().toLowerCase()) {
    out.push("the business name typed in full");
  }
  return out;
}

const list = (xs: string[]) =>
  xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;

/** "I checked: Acme Supply loses X and gets Y free until Jan 3, 2027." Built from the staged rows and the server's `lost`. */
export function tickWords(a: {
  rows: Rows;
  staged: Record<string, Staged>;
  lost: Lost[];
  tenantName: string;
  now: Date;
}): string {
  const label = (k: string) => a.rows.get(k)?.label ?? "a feature";
  const loses = a.lost.map((l) => label(l.key));
  const gets = Object.entries(a.staged)
    .filter(([k, s]) => s.to && a.rows.get(k) && !a.rows.get(k)!.inPlan)
    .map(([k, s]) => {
      const until = typeof s.end === "number" ? ` until ${endDate(s.end, a.now)}` : "";
      return `${label(k)} free${until}`;
    });
  const parts = [
    loses.length ? `loses ${list(loses)}` : "",
    gets.length ? `gets ${list(gets)}` : "",
  ].filter(Boolean);
  return `I checked: ${a.tenantName} ${parts.join(" and ") || "keeps what it has"}.`;
}

/** A refusal the server sent for a set that can never save as it stands, in a sentence with its next step. */
export function refusalSentence(body: { code?: string; key?: string }, rows: Rows): string | null {
  const label = body.key ? (rows.get(body.key)?.label ?? "This feature") : "This feature";
  if (body.code === API_ERROR_CODES.END_DATE_REQUIRED) {
    return `Choose how long ${label} is free before you save. Nothing was saved.`;
  }
  if (body.code === API_ERROR_CODES.EXTRA_STILL_BILLED) {
    return `${label} is an extra this business pays for, so turning it off would not stop the charge. End the extra in Plan and price. Nothing was saved.`;
  }
  return null;
}

/** The 409's cause: an exception ended, or somebody saved. Never a person's name. */
export function conflictSentence(
  body: { cause?: FeatureInputsChangedCause; expiredKeys?: string[] },
  rows: Rows,
): string {
  if (body.cause === "EXPIRED") {
    const names = (body.expiredKeys ?? []).map((k) => rows.get(k)?.label ?? "a feature");
    const which = names.length ? ` (${names.join(", ")})` : "";
    return `An exception ended since you opened Setup${which}. Nothing was saved.`;
  }
  if (body.cause === "CHANGED")
    return "Someone saved a change since you opened Setup. Nothing was saved.";
  return "This business changed since you opened Setup. Nothing was saved.";
}
