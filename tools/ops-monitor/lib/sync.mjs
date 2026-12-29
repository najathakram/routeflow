// Register sync: until the lead switches the register to generated mode, the hand-edited
// register/WORK-REGISTER.md and priorities/OWNER-QUEUE.md stay the source for those rows. This
// module turns what changed in them into events. It is idempotent: it diffs each register row
// against the last register-sourced values the fold recorded (`item.registerFields`), so running
// it twice emits nothing the second time, and a lane's own edit of a field the register never
// touched again is never overwritten.
//
// syncEvents / planSync are pure. runSync does the IO (pull, build, append) and is what
// `rf sync`, the PC monitor's 5-minute timer and `rf brief --refresh` call.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { BUG_ID_RE, DONE_STATUSES } from "./schema.mjs";
import { freedItems } from "./next.mjs";
import {
  parsePlanTrains,
  parseRegisterReport,
  pickLatestPlan,
  planFamilies,
  plain,
  tables,
} from "./backfill.mjs";
import { loadConfig, machineId, specsDir as defaultSpecsDir } from "./config.mjs";
import { newEventId } from "./ids.mjs";
import { fold } from "./fold.mjs";
import { validateEvent } from "./schema.mjs";
import { redact } from "./cloud.mjs";

export const SYNC_ACTOR = "register-sync";
const BACKFILL_ACTOR = "backfill";
export const BOARD_DROP_NOTE = "board snapshot is a generated view, not a source (lead 10-19)";
const ANSWERED_WORDS = new Set(["ANSWERED", "DONE", "STANDING YES", "DEFAULT IN EFFECT"]);
const QUEUE_STATUS_RE = /\b(ANSWERED|DONE|STANDING YES|DEFAULT IN EFFECT|BOOKED|OPEN|CHECK)\b/;
const DECISION_FILE_RE = /\bD-\d{4}-\d{2}-\d{2}-[A-Za-z0-9._-]*?\.md\b/;
// Fields a register cell can empty; an emptied cell clears them (other fields are never cleared).
const NULLABLE = new Set([
  "lane",
  "train",
  "area",
  "parent",
  "eta",
  "gate",
  "trainLabel",
  "statusText",
]);
// A `blocked` event the register raised carries this prefix; only those are lifted by the register.
const REGISTER_BLOCK = "register status:";
// Plans per pass: a write that lands between the read and the append makes the plan stale.
const SYNC_TRIES = 3;

const clip = (s, n) => (s.length > n ? s.slice(0, n).trimEnd() : s);
const norm = (s) =>
  String(s ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

/** True when the register (not the monitor) created the item: its register-sourced fields exist. */
export function isRegisterOwned(it) {
  return it?.source === "register" || Object.keys(it?.registerFields ?? {}).length > 0;
}

/**
 * The legacy collision case: a monitor item that squats on a plain register number, namely one the
 * one-time backfill created, or a numeric-id item that was never register-sourced (a pre-W- `rf item
 * new`). Such an item yields its number (sync renames it). Any other item sharing a register row's
 * id is a real collision that sync refuses.
 */
export function isLegacyMonitorItem(it) {
  if (!it || isRegisterOwned(it)) return false;
  const creator = (it.history ?? []).find((h) => h.kind === "item.new")?.actor;
  return creator === BACKFILL_ACTOR || /^\d+$/.test(it.id);
}

/** The alias a legacy monitor item moves to, free among `taken`: OQ-<key>, BOARD-<id> or W-<id>. */
export function aliasFor(it, taken) {
  const tags = it.tags ?? [];
  if (tags.includes("owner-queue")) {
    const key = (tags.find((t) => t !== "owner-queue") ?? "").replace(/[^A-Za-z0-9.]/g, "");
    if (key) {
      let base = `OQ-${key.slice(0, 20)}`;
      if (!taken.has(base)) return base;
      for (let n = 2; ; n++) {
        const suffix = `.${n}`;
        base = `OQ-${key.slice(0, 20 - suffix.length)}${suffix}`;
        if (!taken.has(base)) return base;
      }
    }
  }
  const prefix = tags.includes("problem") || tags.includes("owner-ask") ? "BOARD" : "W";
  let alias = `${prefix}-${it.id}`;
  for (let n = 2; taken.has(alias); n++) alias = `${prefix}-${it.id}.${n}`;
  return alias;
}

/** Register row ids that appear more than once, in first-seen order. */
export function duplicateRowIds(ids) {
  const seen = new Set();
  const dup = [];
  for (const id of ids) {
    if (seen.has(id) && !dup.includes(id)) dup.push(id);
    seen.add(id);
  }
  return dup;
}

/** "human" (default) or "generated". */
export function registerModeOf(config) {
  return config?.registerMode === "generated" ? "generated" : "human";
}

/** Order-insensitive structural equality for the plain JSON values a draft holds. */
function same(a, b) {
  return stable(a) === stable(b);
}
function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(v[k])}`)
      .join(",")}}`;
  return JSON.stringify(v === undefined ? null : v);
}

// ---------------------------------------------------------------------------------------------
// Owner queue

/**
 * Every decision table of OWNER-QUEUE.md (header has "Recommended answer") ->
 * [{ key, title, register, recommended, statusWord, decisionFile }]. `key` is the leading token of
 * the first cell (`N1`, `12`); `statusWord` the first status word in that cell; `decisionFile`
 * the first `D-YYYY-MM-DD-….md` anywhere in the row.
 */
export function parseOwnerQueueRows(md) {
  const out = [];
  for (const t of tables(md ?? "")) {
    const head = t.header.map((h) => plain(h).toLowerCase());
    const itemCol = head.indexOf("item");
    const recCol = head.indexOf("recommended answer");
    if (itemCol < 0 || recCol < 0) continue;
    const keyCol = head.indexOf("#") >= 0 ? head.indexOf("#") : 0;
    const regCol = head.indexOf("register");
    for (const row of t.rows) {
      const c = row.cells;
      const first = plain(c[keyCol] ?? "");
      const key = (/^\S+/.exec(first) ?? [""])[0];
      const title = plain(c[itemCol] ?? "");
      if (!key || !title) continue;
      const register = [];
      if (regCol >= 0)
        for (const m of plain(c[regCol] ?? "").matchAll(/\d+/g))
          if (!register.includes(m[0])) register.push(m[0]);
      out.push({
        key,
        title,
        register,
        recommended: plain(c[recCol] ?? ""),
        statusWord: QUEUE_STATUS_RE.exec(first)?.[1] ?? null,
        decisionFile: DECISION_FILE_RE.exec(c.join(" "))?.[0] ?? null,
      });
    }
  }
  return out;
}

/**
 * An owner-queue row is answered by a status word ANSWERED / DONE / STANDING YES / DEFAULT IN
 * EFFECT, or (with no status word at all) by linking a decisions/D-*.md file. BOOKED, OPEN and
 * CHECK are never answered, even when they cite a decision file.
 */
export function rowAnswer(row) {
  if (row.statusWord) {
    return ANSWERED_WORDS.has(row.statusWord) ? row.statusWord : null;
  }
  return row.decisionFile ? "ANSWERED" : null;
}

/** The queue decision items a row stands for: same title, else the one item carrying its key tag. */
function itemsForRow(row, queueItems) {
  const t = norm(clip(row.title, 300));
  const byTitle = queueItems.filter((it) => norm(it.title) === t);
  if (byTitle.length) return byTitle;
  const byKey = queueItems.filter((it) =>
    it.tags.some((tag) => tag === row.key || tag.startsWith(`${row.key} `)),
  );
  return byKey.length === 1 ? byKey : [];
}

// ---------------------------------------------------------------------------------------------
// Plan

/**
 * The events that bring the fold in line with the hand-kept files, plus a summary.
 * `state` is fold(events). Pure.
 */
export function planSync({
  state,
  registerMd = "",
  ownerQueueMd = "",
  planMd = "",
  planName = "the plan",
  config,
  machine,
  now,
  rand = Math.random,
  mask = (t) => t,
}) {
  const events = [];
  const summary = {
    registerNew: 0,
    registerEdits: 0,
    answered: 0,
    dropped: 0,
    planNew: 0,
    planEdits: 0,
    planDropped: 0,
    skipped: [],
    invalid: [],
    renamed: [],
    collisions: [],
    refused: null,
  };
  const emit = (kind, item, data) => {
    const tsMs = now + events.length;
    const ev = {
      v: 1,
      id: newEventId(machine, tsMs, rand),
      ts: new Date(tsMs).toISOString(),
      machine,
      actor: SYNC_ACTOR,
      lane: null,
      kind,
      item,
      data,
    };
    const v = validateEvent(ev);
    if (!v.ok) {
      summary.invalid.push({ item, kind, errors: v.errors });
      return false;
    }
    events.push(ev);
    return true;
  };

  const emitBlock = (id, text) =>
    emit("blocked", id, { by: clip(`${REGISTER_BLOCK} ${text}`, 300) });

  // ---- register rows ----
  const releases = new Set(
    [...state.items.values()].filter((i) => i.type === "release").map((i) => i.id),
  );
  const known = new Set(state.items.keys());
  const { drafts: allDrafts } = parseRegisterReport(registerMd ?? "", config, mask);
  // A register with duplicate row ids is a corrupted snapshot: ingest none of it (the owner queue
  // still syncs) and say so, rather than create phantom rows from whichever copy came first.
  const dupes = duplicateRowIds(allDrafts.map((d) => d.id));
  if (dupes.length) summary.refused = `duplicate register row ids: ${dupes.join(", ")}`;
  const drafts = dupes.length ? [] : allDrafts;
  // ---- plan trains: one release item per family (T5a + T5b -> T5), BEFORE the register rows so a
  // row's `train: "T5"` is known in this same batch; old trains absent from the plan are dropped ----
  const planFams = planMd
    ? planFamilies(parsePlanTrains(planMd), {
        known: new Set([...known, ...allDrafts.map((d) => d.id)]),
        extraMembers: (fid) => allDrafts.filter((d) => d.fields.train === fid).map((d) => d.id),
      })
    : [];
  for (const fam of planFams) {
    const ex = state.items.get(fam.id);
    const want = { title: fam.title, members: fam.members, parts: fam.parts };
    if (!ex) {
      if (
        emit("item.new", fam.id, {
          ...want,
          type: "release",
          priority: "P1",
          status: "planned",
          source: "plan",
        })
      ) {
        summary.planNew++;
        releases.add(fam.id);
        known.add(fam.id);
      }
      continue;
    }
    if (ex.type !== "release") continue;
    releases.add(fam.id);
    const diff = {};
    for (const [k, v] of Object.entries(want)) if (!same(v, ex[k] ?? [])) diff[k] = v;
    if (Object.keys(diff).length && emit("item.edit", fam.id, { fields: diff }))
      summary.planEdits++;
  }
  if (planFams.length) {
    const inPlan = new Set(planFams.map((f) => f.id));
    for (const it of state.items.values()) {
      if (it.type !== "release" || inPlan.has(it.id) || DONE_STATUSES.includes(it.status)) continue;
      const creator = (it.history ?? []).find((h) => h.kind === "item.new")?.actor;
      if (!["plan", "board"].includes(it.source) && creator !== BACKFILL_ACTOR) continue;
      if (emit("status", it.id, { status: "dropped", note: `not in ${planName}` }))
        summary.planDropped++;
    }
  }

  const renamed = new Map(); // old id -> alias, for the later passes of this same batch
  const idNow = (id) => renamed.get(id) ?? id;
  for (const draft of drafts) {
    const id = draft.id;
    if (BUG_ID_RE.test(id)) {
      summary.skipped.push({ item: id, reason: "registry bug id" });
      continue;
    }
    const fields = { ...draft.fields };
    // A train the fold does not know cannot be set (it would refuse the whole batch); the label
    // still carries it. A cell that names several ("R1b+R2 train") takes the first one the fold
    // knows, so every machine and the cloud's dry count agree (W-831). Same filter on every pass.
    if (fields.train && !releases.has(fields.train)) {
      const known = [...String(fields.trainLabel ?? "").matchAll(/\b([RT]\d{1,2}[a-z]?)\b/g)]
        .map((m) => m[1])
        .find((t) => releases.has(t));
      if (known) fields.train = known;
      else delete fields.train;
    }
    const it = state.items.get(id);
    if (it && !isRegisterOwned(it)) {
      if (!isLegacyMonitorItem(it)) {
        // Some other item holds this number: merge nothing, raise the collision alarm.
        summary.collisions.push(id);
        summary.skipped.push({ item: id, reason: "id collision with a monitor item" });
        continue;
      }
      const alias = aliasFor(it, known);
      if (!emit("item.rename", id, { to: alias })) continue;
      renamed.set(id, alias);
      summary.renamed.push({ from: id, to: alias });
      known.add(alias);
      known.delete(id);
      if (releases.delete(id)) releases.add(alias);
      if (emit("item.new", id, fields)) {
        summary.registerNew++;
        known.add(id);
        if (fields.type === "release") releases.add(id);
        if (draft.blocked) emitBlock(id, draft.blocked);
      }
      continue;
    }
    if (!it) {
      if (emit("item.new", id, fields)) {
        summary.registerNew++;
        known.add(id);
        if (fields.type === "release") releases.add(id);
        if (draft.blocked) emitBlock(id, draft.blocked);
      }
      continue;
    }
    // A register row that says "blocked" keeps the item's status and blocks it; leaving "blocked"
    // lifts only a block the register itself raised.
    if (draft.blocked && !it.blocked) emitBlock(id, draft.blocked);
    else if (!draft.blocked && it.blocked && String(it.blocked.by ?? "").startsWith(REGISTER_BLOCK))
      emit("unblocked", id, { note: "register status no longer blocked" });
    const last = it.registerFields ?? {};
    const diff = {};
    for (const [k, v] of Object.entries(fields)) {
      if (k === "source") continue;
      if (!(k in last) || !same(v, last[k])) diff[k] = v;
    }
    for (const k of Object.keys(last)) {
      if (NULLABLE.has(k) && !(k in fields) && last[k] !== null) diff[k] = null;
    }
    if (Object.keys(diff).length === 0) continue;
    if (emit("item.edit", id, { fields: { ...diff, source: "register" } })) summary.registerEdits++;
  }

  // ---- owner queue ----
  const queueItems = [...state.items.values()].filter(
    (it) => Array.isArray(it.tags) && it.tags.includes("owner-queue"),
  );
  const answeredNow = new Set();
  for (const row of parseOwnerQueueRows(ownerQueueMd ?? "")) {
    const word = rowAnswer(row);
    if (!word) continue;
    for (const it of itemsForRow(row, queueItems)) {
      if (it.answeredAt || answeredNow.has(it.id)) continue;
      const data = {
        question: clip(row.title, 600),
        answer: clip(`${word} → ${row.decisionFile ?? "-"}`, 600),
      };
      if (row.recommended) data.recommended = clip(row.recommended, 600);
      if (emit("owner-decision", idNow(it.id), data)) {
        answeredNow.add(it.id);
        summary.answered++;
      }
    }
  }

  // ---- board-sourced items ----
  // Only what the backfill imported from the board snapshot (actor `backfill`, tag problem or
  // owner-ask), and only once: a lane's own item with those tags, or an item a human revived after
  // the drop, is never touched.
  for (const it of state.items.values()) {
    if (it.status === "dropped") continue;
    const tags = it.tags ?? [];
    if (!tags.includes("problem") && !tags.includes("owner-ask")) continue;
    const history = it.history ?? [];
    if (history.find((h) => h.kind === "item.new")?.actor !== BACKFILL_ACTOR) continue;
    if (history.some((h) => h.kind === "status" && h.status === "dropped")) continue;
    if (emit("status", idNow(it.id), { status: "dropped", note: BOARD_DROP_NOTE }))
      summary.dropped++;
  }

  return { events, summary, refused: summary.refused, collisions: summary.collisions };
}

/** Pure: the events only (see planSync). */
export function syncEvents(args) {
  return planSync(args).events;
}

// ---------------------------------------------------------------------------------------------
// IO

const readText = (p) => {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
};

/**
 * Pull, build, append: one sync pass over the specs clone. The pull runs under the specs lock.
 * With `lockWaitMs` (the monitor's timer) it waits up to that long for the lock, so the collector's
 * 30-second specs pass cannot starve it; without it the lock is tried once. A lock still busy skips
 * this pass with `{ ran: false, reason: "busy" }`.
 * Returns `{ ran, events, appended, pushed, warnings, summary, pullError }`; `dry` builds without
 * appending. `pulled: true` means the caller just pulled: no pull here. The clone is read and the
 * events are planned WITHOUT the lock (a minute and more on a busy PC); the append takes it, and
 * writes only if nothing the plan read has changed since, else the pass plans again.
 * In generated register mode nothing runs (the register is an output).
 */
export async function runSync({
  dir = defaultSpecsDir(),
  home,
  env = process.env,
  machine,
  now = Date.now(),
  dry = false,
  push = true,
  bugIds,
  rand,
  mask,
  lockWaitMs = 0,
  pulled: justPulled = false,
} = {}) {
  const store = await import("./store.mjs");
  const config = loadConfig(dir);
  if (registerModeOf(config) === "generated") return { ran: false, reason: "generated" };
  const pull = () => store.syncSpecs(dir, { bugIds });
  let pulled;
  if (justPulled) {
    pulled = { ran: true, value: null };
  } else if (lockWaitMs > 0) {
    try {
      pulled = { ran: true, value: await store.withSpecsLock(pull, { home, waitMs: lockWaitMs }) };
    } catch (err) {
      if (!/could not acquire specs lock/.test(String(err?.message ?? err))) throw err;
      pulled = { ran: false };
    }
  } else {
    pulled = await store.tryWithSpecsLock(pull, { home });
  }
  if (!pulled.ran) return { ran: false, reason: "busy" };
  const startedAt = Date.now();
  for (let tries = 1; tries <= SYNC_TRIES; tries++) {
    const basis = await store.headSha(dir);
    const stored = store.readAllEvents(dir);
    const state = fold(stored);
    const planDir = join(dir, "releases");
    let planName = null;
    try {
      planName = pickLatestPlan(readdirSync(planDir), (f) =>
        (readText(join(planDir, f)) ?? "").slice(0, 2000),
      );
    } catch {
      // no releases folder: no plan
    }
    const out = planSync({
      state,
      registerMd: readText(join(dir, "register", "WORK-REGISTER.md")) ?? "",
      ownerQueueMd: readText(join(dir, "priorities", "OWNER-QUEUE.md")) ?? "",
      planMd: planName ? (readText(join(dir, "releases", planName)) ?? "") : "",
      planName: planName ?? undefined,
      config,
      machine: machine ?? machineId(config, env),
      now: now + Date.now() - startedAt,
      rand,
      mask,
    });
    const result = {
      ran: true,
      events: out.events,
      summary: out.summary,
      refused: out.refused,
      collisions: out.collisions,
      // Read after this pass's events: a register row going live here frees its dependants now.
      freed: freedItems(out.events.length ? fold([...stored, ...out.events]) : state),
      appended: 0,
      pushed: false,
      warnings: [],
      pullError: pulled.value?.error ?? null,
    };
    if (dry || out.events.length === 0) return result;
    const res = await store.appendEvents(out.events, { dir, home, push, bugIds, basis });
    if (res.moved) continue;
    result.appended = res.events.length;
    result.pushed = res.pushed;
    result.warnings = res.warnings;
    return result;
  }
  return { ran: false, reason: "busy" };
}

/**
 * One line for a runSync result that appended nothing (the timer logs it once per change), or null
 * when the pass appended events (the caller logs those).
 */
export function describeSyncOutcome(res, { mask = (t) => t } = {}) {
  if (!res) return "register sync: no result";
  if (res.ran === false) {
    if (res.reason === "busy") return `register sync skipped: busy (specs lock held)`;
    if (res.reason === "generated") return "register sync off: the register is in generated mode";
    return `register sync did not run: ${res.reason ?? "unknown reason"}`;
  }
  if (res.appended > 0) return null;
  const parts = [];
  if (res.pullError) parts.push(`pull failed: ${mask(redact(res.pullError)).slice(0, 200)}`);
  if (res.warnings?.length)
    parts.push(`warnings: ${mask(redact(res.warnings.join("; "))).slice(0, 200)}`);
  if (res.events?.length && !res.appended)
    parts.push(`${res.events.length} event(s) planned, none appended`);
  return parts.length
    ? `register sync: ${parts.join("; ")}`
    : "register sync: register and events agree (0 changes)";
}

/**
 * How many events a sync would append right now: a DRY planSync over the given events and the
 * hand-kept files (pure, read-only, so the cloud can run it on its clone). null in generated mode.
 * The items-stale alarm fires only when this is >= 1, so a register commit that syncs to nothing
 * (notes, formatting) never raises it, and an unrelated lane event never hides a stalled sync.
 */
export function pendingRegisterChanges({
  events,
  registerMd = "",
  ownerQueueMd = "",
  planMd = "",
  planName,
  config,
  now = Date.now(),
  mask = (t) => t,
}) {
  if (registerModeOf(config) === "generated") return null;
  const out = planSync({
    state: fold(events ?? []),
    registerMd,
    ownerQueueMd,
    planMd,
    planName,
    config,
    machine: "dry-run",
    now,
    rand: () => 0.5,
    mask,
  });
  return out.events.length;
}
