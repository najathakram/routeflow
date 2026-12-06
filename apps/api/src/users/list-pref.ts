import {
  ValidatorConstraint,
  type ValidationArguments,
  type ValidatorConstraintInterface,
} from "class-validator";

// W-1374 P-61c: the api's runtime copy of the list kit's stored-shape rule in
// `@routeflow/types` list-screens.ts (api code does not value-import that package, see
// no-runtime-workspace-imports.spec.ts). users.controller.preferences.spec.ts pins the ids, the
// byte cap and the verdicts equal to the shared `checkListPrefWrite`. The value is stored as the
// JSON string on `UserPreference.value`; the `list.<screenId>` keys sit beside the pageSize keys.

export const LIST_SCREEN_IDS = ["creditNotes", "invoices", "customers"] as const;
export const LIST_PREF_MAX_BYTES = 8192;
const MAX_HIDDEN = 40;
const MAX_ID_LENGTH = 64;
const FIELDS = new Set(["v", "hidden", "views"]);

export function listPrefKeys(): string[] {
  return LIST_SCREEN_IDS.map((id) => `list.${id}`);
}

type ListPrefError =
  | "unknown-screen"
  | "not-object"
  | "too-large"
  | "bad-version"
  | "unknown-field"
  | "bad-hidden"
  | "bad-views";

/** null when the JSON string may be stored, else the first refusal (same order as the shared check). */
export function checkListPrefValue(screenId: string, raw: unknown): ListPrefError | null {
  if (!(LIST_SCREEN_IDS as readonly string[]).includes(screenId)) return "unknown-screen";
  if (typeof raw !== "string") return "not-object";
  // The stored value is the raw string, so the cap is on the raw bytes (whitespace padding counts).
  if (Buffer.byteLength(raw, "utf8") > LIST_PREF_MAX_BYTES) return "too-large";
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return "not-object";
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "not-object";
  const obj = value as Record<string, unknown>;
  if (obj.v !== 1) return "bad-version";
  if (Object.keys(obj).some((k) => !FIELDS.has(k))) return "unknown-field";
  const { hidden, views } = obj;
  if (!Array.isArray(hidden) || hidden.length > MAX_HIDDEN) return "bad-hidden";
  if (
    !hidden.every((id) => typeof id === "string" && id.length > 0 && id.length <= MAX_ID_LENGTH)
  ) {
    return "bad-hidden";
  }
  if (!Array.isArray(views) || views.length > 0) return "bad-views";
  return null;
}

@ValidatorConstraint({ name: "listPrefValue", async: false })
export class ListPrefValue implements ValidatorConstraintInterface {
  validate(value: unknown, args?: ValidationArguments): boolean {
    return checkListPrefValue(String(args?.constraints[0]), value) === null;
  }
  defaultMessage(args?: ValidationArguments): string {
    return `list.${String(args?.constraints[0])} must be a ListPrefV1 JSON string of at most ${LIST_PREF_MAX_BYTES} bytes`;
  }
}
