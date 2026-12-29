// Statuses written from facts the monitor already polls (PRs, merges, deploys), so a lane that forgot
// `rf status` no longer leaves an item stuck. planAutoStatus is pure; runAutoStatus does the IO.
//
//   all explicitly linked PRs landed (train landings included) -> shipping
//   ... and the last of them landed at or before the latest SUCCESS deploy of BOTH api and web -> live
//   an open (non-draft) linked PR                                -> review
// An open PR that names an item (link-check.mjs itemsNamedBy) gets its link event in the same pass.
//
// Guards: an item with an open child, or with a PR linked as a part, stays where it is when its PRs land;
// an item somebody took back from live needs a merge that landed after it was live; forward-only (a status is never lowered, and live/verified/parked/dropped never move);
// blocked items are skipped; a linked PR closed unmerged is ignored while another linked PR exists;
// an item a lane touched within GRACE_MS (10 min) waits (the lane may be about to
// write its own status); a status the lane wrote AFTER the merge (work reopened) is never overridden;
// the same item + status + PR set is written once; only PRs linked to the item by an event count
// (never a branch or title that merely names it). Events carry actor `auto-status` and a note
// that names the PRs, which is also the dedupe key.
import { fold, openChildren } from "./fold.mjs";
import { newEventId } from "./ids.mjs";
import { itemsNamedBy } from "./link-check.mjs";
import { landedAt } from "./reconcile.mjs";
import { STATUSES } from "./schema.mjs";
import { deployCut } from "./snapshot.mjs";
import { machineId, loadConfig, opsHome, specsDir as defaultSpecsDir } from "./config.mjs";

export const AUTO_STATUS_ACTOR = "auto-status";
export const GRACE_MS = 10 * 60_000;
export const CATCH_UP_MAX = 1000;
export const MAX_EVENTS_PER_RUN = 20;

const rank = (s) => STATUSES.indexOf(s);
// Statuses auto-status never moves an item out of.
const FROZEN = new Set(["live", "verified", "parked", "dropped"]);
const NOTE_RE = /^auto-status: PR (#\d+(?:, #\d+)*)/;
const toMs = (t) => {
  const n = Date.parse(t ?? "");
  return Number.isFinite(n) ? n : null;
};

/** Dedupe keys of the auto-status events already written: `item|status|#11, #12`. */
function writtenKeys(events) {
  const keys = new Set();
  for (const e of events ?? []) {
    if (e.actor !== AUTO_STATUS_ACTOR || e.kind !== "status") continue;
    const m = NOTE_RE.exec(e.data?.note ?? "");
    if (m) keys.add(`${e.item}|${e.data.status}|${m[1]}`);
  }
  return keys;
}

/**
 * Pure: `{ events, capped }`. `state` = fold() of `events`; `prs` = { open, merged } as the github source
 * holds them; `deploys` = the railway/github deploy rows the snapshot reads.
 */
export function planAutoStatus({
  state,
  events = [],
  prs,
  deploys = [],
  master = null,
  now,
  machine,
  rand,
  max = MAX_EVENTS_PER_RUN,
  graceMs = GRACE_MS,
}) {
  const mergedRaw = prs?.merged ?? [];
  const openRaw = prs?.open ?? [];
  const mergedBy = new Map(mergedRaw.map((p) => [p.number, p]));
  const openBy = new Map(openRaw.map((p) => [p.number, p]));
  const closedSet = new Set(prs?.closed ?? []); // closed without merging (superseded)
  // strict: every api/web service needs a SUCCESS deploy covering the merge (live never moves back)
  const cut = deployCut(deploys, mergedRaw, master, { strict: true });
  const written = writtenKeys(events);
  const due = [];

  for (const it of state.items.values()) {
    const all = it.links?.prs ?? [];
    // A closed-unmerged PR is ignored while another linked PR exists; all closed -> nothing lands, no move.
    const live = all.filter((n) => !closedSet.has(n));
    const linked = live.length ? live : all;
    if (linked.length === 0 || FROZEN.has(it.status) || it.blocked) continue;
    const history = (it.history ?? []).filter((h) => h.actor !== AUTO_STATUS_ACTOR);
    const lastTouch = Math.max(0, ...history.map((h) => toMs(h.ts) ?? h.ts ?? 0));
    if (now - lastTouch < graceMs) continue;
    const explicitStatusAt = Math.max(
      0,
      ...history.filter((h) => h.status !== undefined).map((h) => toMs(h.ts) ?? h.ts ?? 0),
    );

    // Where each linked PR stands: landed (at ms), open, or unknown (not seen, closed, or in an unlanded train).
    let landed = 0;
    let latestLanded = -Infinity;
    let openOne = false;
    for (const n of linked) {
      const m = mergedBy.get(n);
      const at = m ? landedAt(m, mergedRaw).at : null;
      if (at !== null && at !== undefined) {
        landed++;
        latestLanded = Math.max(latestLanded, at);
      } else if (openBy.has(n) && !openBy.get(n).draft) openOne = true;
    }
    const allLanded = landed === linked.length;
    if (allLanded) {
      if (linked.some((n) => it.partPrs.includes(n)) || openChildren(state.items, it.id).length)
        continue;
      const wasLive = (it.history ?? []).filter((h) => h.status === "live").map((h) => h.ts);
      if (latestLanded <= Math.max(-Infinity, ...wasLive)) continue; // taken back: not by the same merge
    }

    let target = null;
    let reason = null;
    if (allLanded) {
      if (latestLanded <= cut) {
        target = "live";
        reason = "merged and in the latest deploy";
      } else {
        target = "shipping";
        reason = "merged to master";
      }
    } else if (openOne) {
      target = "review";
      reason = "open for review";
    }
    if (!target || rank(target) <= rank(it.status)) continue;
    // Work reopened by a lane after the merge: its status stands.
    if (allLanded && rank(it.status) < rank("shipping") && explicitStatusAt > latestLanded)
      continue;

    const prKey = linked.map((n) => `#${n}`).join(", ");
    if (written.has(`${it.id}|${target}|${prKey}`)) continue;
    due.push({ id: it.id, status: target, note: `auto-status: PR ${prKey} ${reason}` });
  }

  due.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const out = due.slice(0, max).map((d, i) => ({
    v: 1,
    id: newEventId(machine, now + i, rand),
    ts: new Date(now + i).toISOString(),
    machine,
    actor: AUTO_STATUS_ACTOR,
    lane: null,
    kind: "status",
    item: d.id,
    data: { status: d.status, note: d.note.slice(0, 500) },
  }));
  return { events: out, capped: Math.max(0, due.length - max) };
}

/** Pure: a link event per item an open PR names and is not linked to yet. */
export function planAutoLinks({ state, open = [], now, machine, rand }) {
  const due = open.flatMap((p) =>
    itemsNamedBy(p, state.items)
      .filter(({ id }) => !state.items.get(id).links.prs.includes(p.number))
      .map(({ id, part }) => ({ id, data: { prs: [p.number], ...(part ? { part } : {}) } })),
  );
  return due.slice(0, MAX_EVENTS_PER_RUN).map((d, i) => ({
    v: 1,
    id: newEventId(machine, now + i, rand),
    ts: new Date(now + i).toISOString(),
    machine,
    actor: AUTO_STATUS_ACTOR,
    lane: null,
    kind: "link",
    item: d.id,
    data: d.data,
  }));
}

/** One pass's plan: the missing links, then the moves they and the older links allow. */
async function planPass({ events, sources, now, machine, rand, lookup, catchUp }) {
  const gh = sources.github;
  let state = fold(events);
  const links = planAutoLinks({ state, open: gh.data.open ?? [], now, machine, rand });
  if (links.length) state = fold([...events, ...links]);
  const { events: moves, capped } = planAutoStatus({
    state,
    events,
    prs: await withLookups(state, gh, lookup),
    deploys: sources.railway?.data?.deploys ?? [],
    master: gh.data.master ?? null,
    now: now + links.length, // event ids carry the time: no two alike
    machine,
    rand,
    ...(catchUp ? { max: CATCH_UP_MAX } : {}),
  });
  return { planned: [...links, ...moves], capped };
}

/** Why no item can go `live` this pass (no SUCCESS api AND web deploy row), or null. A silent 0 reads as "all fine". */
function deployNoteOf(sources, gh) {
  const rows = sources.railway?.data?.deploys ?? [];
  if (deployCut(rows, gh.data.merged ?? [], gh.data.master ?? null, { strict: true }) !== -Infinity)
    return null;
  const why = sources.railway?.error
    ? ` (railway: ${String(sources.railway.error).slice(0, 120)})`
    : "";
  return `no SUCCESS deploy row for api and web${why}: nothing can go live in this pass`;
}

/**
 * The polled PR facts plus, via `lookup(numbers)`, every linked PR of a movable item the poll does not hold
 * (the merged window is only the newest 50). Throws when the lookup does; callers skip the pass.
 */
async function withLookups(state, gh, lookup) {
  const open = gh.data.open ?? [];
  const merged = gh.data.merged ?? [];
  if (!lookup) return { open, merged, closed: [] };
  const known = new Set([...open, ...merged].map((p) => p.number));
  const want = new Set();
  for (const it of state.items.values()) {
    if (FROZEN.has(it.status) || it.blocked) continue;
    for (const n of it.links?.prs ?? []) if (!known.has(n)) want.add(n);
  }
  if (want.size === 0) return { open, merged, closed: [] };
  const found = await lookup([...want]);
  return { open, merged: [...merged, ...(found.merged ?? [])], closed: found.closed ?? [] };
}

/**
 * IO, run inside the collector's specs pass (`lockHeld`: the lock is held and the clone was just pulled).
 * `sources` = the collector sources with the github + railway deploy rows merged. A missing or failing
 * github source plans nothing (never write from a stale picture). `store` is injectable for tests.
 */
export async function runAutoStatus({
  dir = defaultSpecsDir(),
  home,
  env = process.env,
  machine,
  now = Date.now(),
  push = true,
  lockHeld = true,
  sources,
  store,
  rand,
  lookup,
  catchUp = false,
} = {}) {
  const gh = sources?.github;
  if (!gh?.data || gh.ok === false) return { ran: true, appended: 0, pushed: false };
  store = store ?? (await import("./store.mjs"));
  home = home ?? opsHome(env);
  const me = machine ?? machineId(loadConfig(dir), env);
  const pulled = lockHeld ? null : await store.syncSpecs(dir);
  if (pulled?.ok === false) {
    return { ran: true, appended: 0, pushed: false, pullError: pulled.error };
  }
  const events = store.readAllEvents(dir);
  let plan;
  try {
    plan = await planPass({ events, sources, now, machine: me, rand, lookup, catchUp });
  } catch (err) {
    // fail open: a wrong status is worse than a late one
    return { ran: true, appended: 0, pushed: false, lookupError: String(err?.message ?? err) };
  }
  const { planned, capped } = plan;
  const deployNote = deployNoteOf(sources, gh);
  if (planned.length === 0) return { ran: true, appended: 0, pushed: false, capped, deployNote };
  const res = await store.appendEvents(planned, { dir, home, push, lockHeld: true });
  return {
    ran: true,
    appended: res.events.length,
    pushed: res.pushed,
    warnings: res.warnings,
    capped,
    deployNote,
  };
}

/**
 * One pass outside the monitor server: `rf auto-status [--apply]`. The step above runs only inside a local, long-running
 * monitor (server.mjs `shouldRunRegisterSync`), and the Railway monitor is cloud mode with read-only tokens, so on most
 * days nothing ran it and every status-behind-merge needed a hand sweep (F8). The lead's hourly cycle runs this instead.
 *   poll()   collector-shaped sources ({ github, railway }), polled once
 *   apply    false: plan against the local clone and write nothing; true: take the specs lock, pull, then append
 * Returns { ran, dry, planned, capped } (dry) or runAutoStatus's result (apply); { ran: false, reason } when GitHub
 * could not be read or the lock stayed busy, so a failed poll never reads as "nothing to move".
 */
export async function autoStatusOnce({
  dir = defaultSpecsDir(),
  home,
  env = process.env,
  machine,
  now = Date.now(),
  apply = false,
  push = true,
  poll,
  store,
  lockWaitMs = 5000,
  lookup,
  catchUp = false,
} = {}) {
  store = store ?? (await import("./store.mjs"));
  home = home ?? opsHome(env);
  const sources = await poll();
  const gh = sources?.github;
  if (!gh?.data || gh.ok === false) {
    return { ran: false, reason: `github could not be read: ${gh?.error ?? "no data"}` };
  }
  const me = machine ?? machineId(loadConfig(dir), env);
  if (!apply) {
    const events = store.readAllEvents(dir);
    let plan;
    try {
      plan = await planPass({ events, sources, now, machine: me, lookup, catchUp });
    } catch (err) {
      return { ran: false, reason: `PR lookup failed: ${String(err?.message ?? err)}` };
    }
    return { ran: true, dry: true, ...plan, deployNote: deployNoteOf(sources, gh) };
  }
  const work = async () => {
    const pulled = await store.syncSpecs(dir);
    if (pulled?.ok === false)
      return { ran: true, appended: 0, pushed: false, pullError: pulled.error };
    return runAutoStatus({
      dir,
      home,
      env,
      machine: me,
      now,
      push,
      lockHeld: true,
      sources,
      store,
      lookup,
      catchUp,
    });
  };
  try {
    return await store.withSpecsLock(work, { home, waitMs: lockWaitMs });
  } catch (err) {
    if (!/could not acquire specs lock/.test(String(err?.message ?? err))) throw err;
    return { ran: false, reason: "busy" };
  }
}
