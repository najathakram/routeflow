// List kit registry and stored shape (SA-1300, package P-60).
//
// One home for: the per-screen switch registry, the screen ids, the per-person column-choice
// shape stored on `UserPreference` under `list.<screenId>`, and its caps. The web kit reads the
// registry only through `useListKitEnabled` (apps/web/components/list-kit/switch.ts); the api keeps
// a runtime copy of the ids and caps pinned equal by spec when the list-prefs routes land (P-61c).
//
// The kit is not a paid feature (SA-786): nothing here is a plan key, add-on or developer flag.

export type ListKitState = "off" | "preview" | "on";

export interface ListScreenRow {
  /** off: legacy list, map not read. preview: kit only where the business map says on. on: kit unless the map says off. */
  kit: ListKitState;
  /** The all-rows pager choice (P-65). Only allowed once the screen's endpoint passes the four gates. */
  allRows: boolean;
}

export const LIST_SCREEN_IDS = ["creditNotes", "invoices", "customers"] as const;
export type ListScreenId = (typeof LIST_SCREEN_IDS)[number];

/**
 * Every row stays "off" until the per-business off path (P-61d) and the screen's pins exist. A flip
 * is its own PR: one line here plus its off-path test row and sort-key pin (SA-1300 K7).
 */
export const LIST_SCREENS: Readonly<Record<ListScreenId, Readonly<ListScreenRow>>> = {
  creditNotes: { kit: "off", allRows: false },
  invoices: { kit: "off", allRows: false },
  customers: { kit: "off", allRows: false },
};

export function isListScreenId(value: unknown): value is ListScreenId {
  return typeof value === "string" && (LIST_SCREEN_IDS as readonly string[]).includes(value);
}

export const LIST_PREF_KEY_PREFIX = "list.";

export function listPrefKey(screenId: ListScreenId): string {
  return `${LIST_PREF_KEY_PREFIX}${screenId}`;
}

// ─── Stored shape v1 ──────────────────────────────────────────────────────────

export const LIST_PREF_MAX_HIDDEN = 40;
export const LIST_PREF_MAX_ID_LENGTH = 64;
export const LIST_PREF_MAX_BYTES = 8192;
/** Reserved for saved views (P-64); `views` must be empty in v1. */
export const LIST_VIEW_MAX = 20;
export const LIST_VIEW_NAME_MAX = 40;

/** Hidden ids, not visible ids, so a column added later shows by default. */
export interface ListPrefV1 {
  v: 1;
  hidden: string[];
  views: [];
}

export const EMPTY_LIST_PREF: ListPrefV1 = { v: 1, hidden: [], views: [] };

export type ListPrefWriteError =
  | "unknown-screen"
  | "not-object"
  | "too-large"
  | "bad-version"
  | "unknown-field"
  | "bad-hidden"
  | "bad-views";

const PREF_FIELDS = new Set(["v", "hidden", "views"]);

function utf8Bytes(text: string): number {
  let bytes = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isGoodId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= LIST_PREF_MAX_ID_LENGTH;
}

/** The writer is strict: returns null when the value may be stored, else the first refusal. */
export function checkListPrefWrite(screenId: unknown, value: unknown): ListPrefWriteError | null {
  if (!isListScreenId(screenId)) return "unknown-screen";
  if (!isPlainObject(value)) return "not-object";
  if (utf8Bytes(JSON.stringify(value)) > LIST_PREF_MAX_BYTES) return "too-large";
  if (value.v !== 1) return "bad-version";
  if (Object.keys(value).some((k) => !PREF_FIELDS.has(k))) return "unknown-field";
  const { hidden, views } = value;
  if (!Array.isArray(hidden) || hidden.length > LIST_PREF_MAX_HIDDEN) return "bad-hidden";
  if (!hidden.every(isGoodId)) return "bad-hidden";
  if (!Array.isArray(views) || views.length > 0) return "bad-views";
  return null;
}

export interface ListColumnRule {
  id: string;
  /** False for the select, actions and record number or name columns: never hidden. */
  hideable: boolean;
}

/**
 * The reader is tolerant and never throws: a bad, old or oversize value gives the screen's default
 * columns (nothing hidden); an unknown or removed id is dropped; a not-hideable column stays shown.
 */
export function readListPrefHidden(raw: unknown, columns: readonly ListColumnRule[]): string[] {
  let value: unknown = raw;
  if (typeof raw === "string") {
    if (utf8Bytes(raw) > LIST_PREF_MAX_BYTES) return [];
    try {
      value = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!isPlainObject(value) || value.v !== 1 || !Array.isArray(value.hidden)) return [];
  const hideable = new Set(columns.filter((c) => c.hideable).map((c) => c.id));
  const out: string[] = [];
  for (const id of value.hidden) {
    if (typeof id !== "string" || !hideable.has(id) || out.includes(id)) continue;
    out.push(id);
    if (out.length === LIST_PREF_MAX_HIDDEN) break;
  }
  return out;
}
