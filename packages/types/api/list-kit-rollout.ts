// The business's list kit rollout map (W-1374 P-61d, SA-1300 (b)).
//
// Stored per business in SystemConfig under `settings.listKitRollout` as a JSON object: screenId -> "on" |
// "off". This file holds the ONE parser. The api returns the raw stored string on GET /settings
// (`listKitRollout`) and never parses it: api runtime code does not value-import this package, and a
// second parser would be a second place to get the three-state rules wrong.

import { isListScreenId, type ListScreenId } from "./list-screens";

/** SystemConfig key of the map. The api keeps a runtime copy pinned equal by spec. */
export const LIST_KIT_ROLLOUT_CONFIG_KEY = "settings.listKitRollout";

/** The business's entry for one screen. `missing` is "never set"; `unreadable` is "set, but not understood". */
export type ListKitBusinessEntry = "on" | "off" | "missing" | "unreadable";

export interface ParsedListKitRollout {
  /** Set when the whole value decides every screen (no row, bad JSON, not an object). */
  all: "missing" | "unreadable" | null;
  /** Only known screen ids; a screen absent from the stored object is absent here. */
  entries: Partial<Record<ListScreenId, "on" | "off" | "unreadable">>;
}

export function parseListKitRollout(raw: string | null | undefined): ParsedListKitRollout {
  if (raw === null || raw === undefined) return { all: "missing", entries: {} };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { all: "unreadable", entries: {} };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { all: "unreadable", entries: {} };
  }
  const entries: ParsedListKitRollout["entries"] = {};
  for (const [id, entry] of Object.entries(value)) {
    if (!isListScreenId(id)) continue;
    entries[id] = entry === "on" || entry === "off" ? entry : "unreadable";
  }
  return { all: null, entries };
}

export function listKitEntryFor(
  parsed: ParsedListKitRollout,
  screenId: ListScreenId,
): ListKitBusinessEntry {
  if (parsed.all) return parsed.all;
  return Object.prototype.hasOwnProperty.call(parsed.entries, screenId)
    ? (parsed.entries[screenId] as ListKitBusinessEntry)
    : "missing";
}
