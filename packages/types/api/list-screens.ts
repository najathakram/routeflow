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
/** Saved views (W-1993): at most 20 per screen, named 1 to 40 characters, unique ignoring case. */
export const LIST_VIEW_MAX = 20;
export const LIST_VIEW_NAME_MAX = 40;
/** The built-in view: never stored, always offered, reserved in any case. */
export const LIST_VIEW_DEFAULT_NAME = "Default";
/** Caps inside one view: filter params, and the length of a search or a param value. */
export const LIST_VIEW_MAX_PARAMS = 12;
export const LIST_VIEW_MAX_VALUE = 200;
const PARAM_KEY = /^[A-Za-z0-9_.-]+$/;

export type ListViewDir = "asc" | "desc";

/** One saved view: the hidden columns, the sort, the search and the screen's own URL filter params. */
export interface ListView {
  id: string;
  name: string;
  hidden: string[];
  sort: { key: string; dir: ListViewDir };
  search: string;
  params: Record<string, string>;
}

/** Hidden ids, not visible ids, so a column added later shows by default. */
export interface ListPrefV1 {
  v: 1;
  hidden: string[];
  views: ListView[];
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

const VIEW_FIELDS = ["id", "name", "hidden", "sort", "search", "params"];

function isGoodView(v: unknown): v is ListView {
  if (!isPlainObject(v) || Object.keys(v).length !== VIEW_FIELDS.length) return false;
  const { id, name, hidden, sort, search, params } = v;
  const entries = isPlainObject(params) ? Object.entries(params) : null;
  return (
    isGoodId(id) &&
    typeof name === "string" &&
    name === name.trim() &&
    name.length >= 1 &&
    name.length <= LIST_VIEW_NAME_MAX &&
    Array.isArray(hidden) &&
    hidden.length <= LIST_PREF_MAX_HIDDEN &&
    hidden.every(isGoodId) &&
    isPlainObject(sort) &&
    Object.keys(sort).length === 2 &&
    isGoodId(sort.key) &&
    (sort.dir === "asc" || sort.dir === "desc") &&
    typeof search === "string" &&
    search.length <= LIST_VIEW_MAX_VALUE &&
    entries !== null &&
    entries.length <= LIST_VIEW_MAX_PARAMS &&
    entries.every(
      ([k, x]) =>
        isGoodId(k) &&
        PARAM_KEY.test(k) &&
        typeof x === "string" &&
        x.length <= LIST_VIEW_MAX_VALUE,
    )
  );
}

function areGoodViews(views: unknown): boolean {
  if (!Array.isArray(views) || views.length > LIST_VIEW_MAX || !views.every(isGoodView))
    return false;
  const names = views.map((v) => v.name.toLowerCase());
  const ids = views.map((v) => v.id);
  return (
    new Set(names).size === names.length &&
    new Set(ids).size === ids.length &&
    !names.includes(LIST_VIEW_DEFAULT_NAME.toLowerCase())
  );
}

/** True when the whole value still fits the stored byte cap (the kit checks this before a save). */
export function listPrefFits(pref: ListPrefV1): boolean {
  return utf8Bytes(JSON.stringify(pref)) <= LIST_PREF_MAX_BYTES;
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
  if (!areGoodViews(views)) return "bad-views";
  return null;
}

export interface ListColumnRule {
  id: string;
  /** False for the select, actions and record number or name columns: never hidden. */
  hideable: boolean;
}

function parsePref(raw: unknown): Record<string, unknown> | null {
  let value: unknown = raw;
  if (typeof raw === "string") {
    if (utf8Bytes(raw) > LIST_PREF_MAX_BYTES) return null;
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return isPlainObject(value) && value.v === 1 ? value : null;
}

function cleanHidden(ids: unknown, columns: readonly ListColumnRule[]): string[] {
  if (!Array.isArray(ids)) return [];
  const hideable = new Set(columns.filter((c) => c.hideable).map((c) => c.id));
  const out: string[] = [];
  for (const id of ids) {
    if (typeof id !== "string" || !hideable.has(id) || out.includes(id)) continue;
    out.push(id);
    if (out.length === LIST_PREF_MAX_HIDDEN) break;
  }
  return out;
}

/**
 * The reader is tolerant and never throws: a bad, old or oversize value gives the screen's default
 * columns (nothing hidden); an unknown or removed id is dropped; a not-hideable column stays shown.
 */
export function readListPrefHidden(raw: unknown, columns: readonly ListColumnRule[]): string[] {
  return cleanHidden(parsePref(raw)?.hidden, columns);
}

export interface ListViewScope {
  columns: readonly ListColumnRule[];
  /** The sort keys the screen allows. */
  sortKeys: readonly string[];
  /** The screen's own URL filter params. */
  paramKeys: readonly string[];
  defaultSort: { key: string; dir: ListViewDir };
}

/**
 * The saved views, read tolerantly: a view that is broken, reserved or a repeat is skipped; an
 * unknown column, sort key (back to the default sort) or param is dropped. Never an error.
 */
export function readListPrefViews(raw: unknown, scope: ListViewScope): ListView[] {
  const views = parsePref(raw)?.views;
  if (!Array.isArray(views)) return [];
  const out: ListView[] = [];
  const seen = new Set([LIST_VIEW_DEFAULT_NAME.toLowerCase()]);
  for (const v of views.slice(0, LIST_VIEW_MAX)) {
    if (!isPlainObject(v) || !isGoodId(v.id) || typeof v.name !== "string") continue;
    const name = v.name.trim();
    if (!name || name.length > LIST_VIEW_NAME_MAX || seen.has(name.toLowerCase())) continue;
    if (out.some((o) => o.id === v.id)) continue;
    seen.add(name.toLowerCase());
    const { sort, params } = v;
    const goodSort =
      isPlainObject(sort) &&
      typeof sort.key === "string" &&
      scope.sortKeys.includes(sort.key) &&
      (sort.dir === "asc" || sort.dir === "desc");
    out.push({
      id: v.id,
      name,
      hidden: cleanHidden(v.hidden, scope.columns),
      sort: goodSort
        ? { key: sort.key as string, dir: sort.dir as ListViewDir }
        : { ...scope.defaultSort },
      search: typeof v.search === "string" ? v.search.slice(0, LIST_VIEW_MAX_VALUE) : "",
      params: Object.fromEntries(
        Object.entries(isPlainObject(params) ? params : {})
          .filter(
            ([k, x]) =>
              scope.paramKeys.includes(k) &&
              PARAM_KEY.test(k) &&
              typeof x === "string" &&
              x.length <= LIST_VIEW_MAX_VALUE,
          )
          .slice(0, LIST_VIEW_MAX_PARAMS),
      ) as Record<string, string>,
    });
  }
  return out;
}
