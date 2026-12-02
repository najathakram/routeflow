// L5b: the freshness panel. One row per routine with its age and a limit. A row whose source does
// not exist yet (or cannot be read) is "not measured", never a stale green.
//
// Sources, all read-only:
//   push-check queue     <RF_HEAVY_SLOT_DIR or ~/.routeflow/heavy-slot>/queue/<ms>-<pid>-<rand>.json
//                        (scripts/lib/heavy-slot.mjs writes them; the age comes from the NAME's ms,
//                        as heavy-slot itself does). The monitor's Docker image holds only
//                        tools/ops-monitor, so it reads the folder instead of importing that lib.
//   fleet records        ~/.routeflow/fleet/<name>.json (lane L4 writes them, scripts/fleet/*.mjs).
//                        The time is the first of at / ts / updatedAt / endedAt / generatedAt. Only a
//                        record with NONE of those keys falls back to the file's mtime: a key that is
//                        present but null means "never ran" (the launcher writes at:null) and reads
//                        stale. ok:false, overall "RED" or an `error` field reads stale too, citing it.
//                        A file that exists but does not parse reads stale ("unreadable"), with an alarm;
//                        only an absent file is not measured.
//                        Names read here: scheduler-heartbeat, merge-desk, owner-ask, code-map, graph,
//                        and disk-<machine> ({ machine, freeGb, at }) for the other machines.
//   jobs                 ~/.routeflow/fleet/jobs/<id>.json ({ id, at, finishedAt, ok, exitCode, tail }),
//                        with each job's everyMinutes from <repo>/scripts/fleet/jobs.json: stale on
//                        ok:false or when older than twice the interval. With no interval there is no
//                        limit, so a good run of any age is not measured, never ok. A time in the
//                        future (job or remote disk) is not measured.
//   code map             <repo>/.claude/code-map/_meta.json generated.generatedAt (the fleet job
//                        code-map-refresh's own stamp), else the top-level generatedAt (a hand landing,
//                        validate-code-map --stamp; the only source before the first auto refresh).
//                        A fleet code-map record wins over both.
//   graph                <repo>/graphify-out/BUILT_AT mtime (a fleet graph record wins)
//   this machine's disk  fs.statfsSync(home), named as L4's probe names it (scripts/fleet/config.json
//                        machine.hosts[hostname] ?? machine.default ?? "pc"), so its own disk file is skipped
//   public window        <specs clone>/ops/visibility-window.json { openedAt, deadline }
//                        (scripts/visibility-watchdog.mjs publishes it), with the repo visibility. Past
//                        the deadline only an explicit PRIVATE reads closed; PUBLIC or an unread
//                        visibility reads stale.
// buildFreshness and freshnessAlarms are pure; readFreshnessInputs does the IO and never throws.
import { readFileSync, readdirSync, statSync, statfsSync } from "node:fs";
import { homedir, hostname as osHostname } from "node:os";
import { join } from "node:path";

const MIN = 60_000;
const HOUR = 60 * MIN;
export const DISK_FLOOR_GB = 10;
export const REMOTE_DISK_MAX_AGE_MS = 30 * MIN;
const TIME_KEYS = ["at", "ts", "updatedAt", "endedAt", "generatedAt"];

/** The fixed rows, in display order. `kind: "fleet"` rows read ~/.routeflow/fleet/<id>.json. */
export const FRESHNESS_ROWS = [
  { id: "push-queue", label: "Push-check queue", limitMs: 30 * MIN, kind: "queue" },
  { id: "scheduler-heartbeat", label: "Scheduler heartbeat", limitMs: 10 * MIN, kind: "fleet" },
  { id: "merge-desk", label: "Merge desk, last run", limitMs: 30 * MIN, kind: "fleet" },
  { id: "owner-ask", label: "Owner ask, last record", limitMs: 24 * HOUR, kind: "fleet" },
  {
    id: "code-map",
    label: "Code map refresh",
    limitMs: 24 * HOUR,
    kind: "fleet",
    fallback: "codeMap",
  },
  { id: "graph", label: "Graph refresh", limitMs: 24 * HOUR, kind: "fleet", fallback: "graph" },
  { id: "public-window", label: "Public-window deadline", limitMs: 0, kind: "window" },
];

/** The record's time: the first of at / ts / updatedAt / endedAt / generatedAt, or null. */
export function stampOf(rec) {
  if (!rec || typeof rec !== "object") return null;
  for (const k of TIME_KEYS) {
    if (typeof rec[k] === "string" && rec[k]) return rec[k];
  }
  return null;
}

/** True when the record carries any time key at all, even a null one. */
function hasTimeKey(rec) {
  return Boolean(rec) && typeof rec === "object" && TIME_KEYS.some((k) => Object.hasOwn(rec, k));
}

function minutes(ms) {
  if (ms < HOUR) return `${Math.round(ms / MIN)} min`;
  if (ms < 48 * HOUR) return `${Math.round((ms / HOUR) * 10) / 10} h`;
  return `${Math.round(ms / (24 * HOUR))} d`;
}

/** A record that exists but cannot be read: its writer is broken, so the row is red, not grey. */
const unreadable = (base, source, why) => ({
  ...base,
  state: "stale",
  ageMs: null,
  at: null,
  value: "unreadable",
  detail: `unreadable record (${source}): ${why}`,
  source,
});

const notMeasured = (base, detail) => ({
  ...base,
  state: "not-measured",
  ageMs: null,
  at: null,
  value: "not measured",
  detail,
});

/** What a record says about its own health, or null when it says nothing bad. */
function notOkReason(rec) {
  if (rec.error) return `error: ${String(rec.error).slice(0, 160)}`;
  if (rec.ok !== false && String(rec.overall ?? "").toUpperCase() !== "RED") return null;
  const why = rec.reason ?? rec.overall ?? "ok:false";
  return `not ok: ${why}${rec.failedAt ? ` (failed at ${rec.failedAt})` : ""}`;
}

/**
 * A row from a record with a time: ok within the limit, stale past it or when the record reports
 * itself not ok, stale when its time key is null ("never ran"), not measured if unreadable.
 */
function ageRow(base, rec, source, now) {
  if (!rec) return notMeasured(base, `no source yet (${source})`);
  if (rec.readError) return unreadable(base, source, rec.readError);
  const bad = notOkReason(rec);
  const at = rec.at ?? null;
  if (at == null) {
    // A record that names a time key with no value never completed a good run: red, not unknown.
    if (rec.neverRan || hasTimeKey(rec) || bad) {
      return {
        ...base,
        state: "stale",
        ageMs: null,
        at: null,
        value: "never ran",
        detail: bad ? `never ran; ${bad}` : "never ran (its time is null)",
        source,
      };
    }
    return notMeasured(base, `${source}: no readable time`);
  }
  const ms = Date.parse(at);
  if (!Number.isFinite(ms)) return notMeasured(base, `${source}: no readable time`);
  const ageMs = now - ms;
  if (ageMs < -MIN) return notMeasured(base, `${source}: its time is in the future`);
  const age = Math.max(0, ageMs);
  const late = age > base.limitMs;
  const why = [];
  if (bad) why.push(bad);
  if (late) why.push(`older than the ${minutes(base.limitMs)} limit`);
  return {
    ...base,
    state: bad || late ? "stale" : "ok",
    ageMs: age,
    at,
    value: `${minutes(age)} ago`,
    detail: why.length ? why.join("; ") : `limit ${minutes(base.limitMs)}`,
    source,
  };
}

function queueRow(base, heavySlot, now) {
  if (!heavySlot || !Array.isArray(heavySlot.tickets)) {
    return notMeasured(base, "no heavy-slot folder on this machine");
  }
  const waits = heavySlot.tickets
    .map((t) => now - t.queuedAtMs)
    .filter((w) => Number.isFinite(w))
    .map((w) => Math.max(0, w));
  if (!waits.length) {
    return {
      ...base,
      state: "ok",
      ageMs: 0,
      at: null,
      value: "empty",
      detail: "no job waiting",
      source: "heavy-slot",
    };
  }
  const oldest = Math.max(...waits);
  const stale = oldest > base.limitMs;
  return {
    ...base,
    state: stale ? "stale" : "ok",
    ageMs: oldest,
    at: new Date(now - oldest).toISOString(),
    value: `${waits.length} waiting, oldest ${minutes(oldest)}`,
    detail: stale
      ? `a job has waited over ${minutes(base.limitMs)}`
      : `limit ${minutes(base.limitMs)}`,
    source: "heavy-slot",
  };
}

function windowRow(base, win, visibility, now) {
  if (!win) return notMeasured(base, "no visibility-window record in the specs clone");
  const deadline = Date.parse(win.deadline ?? "");
  if (!Number.isFinite(deadline)) {
    return notMeasured(base, "the window record has no readable deadline");
  }
  const left = deadline - now;
  if (left >= 0) {
    return {
      ...base,
      state: "ok",
      ageMs: null,
      at: win.deadline,
      value: `${minutes(left)} left`,
      detail: `deadline ${win.deadline}`,
      source: "specs ops/visibility-window.json",
    };
  }
  const vis = String(visibility ?? "").toUpperCase();
  if (vis === "PRIVATE") {
    return {
      ...base,
      state: "ok",
      ageMs: -left,
      at: win.deadline,
      value: "closed",
      detail: `deadline ${win.deadline} passed; the repo is PRIVATE`,
      source: "specs ops/visibility-window.json",
    };
  }
  // PUBLIC, or a visibility we could not read (the GitHub source failed): never "closed".
  return {
    ...base,
    state: "stale",
    ageMs: -left,
    at: win.deadline,
    value: `${minutes(-left)} past the deadline`,
    detail:
      vis === "PUBLIC"
        ? "the repo is still PUBLIC past its window"
        : `repo visibility unknown (${visibility == null || visibility === "" ? "not read" : visibility}) past its window`,
    source: "specs ops/visibility-window.json",
  };
}

function diskRow(d, now, localMachine) {
  const id = d.local ? "disk" : `disk-${d.machine}`;
  const base = {
    id,
    label: `Free disk (${d.machine})`,
    limitMs: d.local ? 0 : REMOTE_DISK_MAX_AGE_MS,
  };
  if (d.readError) return unreadable(base, `fleet/disk-${d.machine}.json`, d.readError);
  const gb = Number(d.freeGb);
  if (!Number.isFinite(gb)) return notMeasured(base, `no readable free space for ${d.machine}`);
  const ms = d.local ? now : Date.parse(d.at ?? "");
  if (!Number.isFinite(ms)) return notMeasured(base, `disk-${d.machine}.json: no readable time`);
  if (now - ms < -MIN)
    return notMeasured(base, `disk-${d.machine}.json: its time is in the future`);
  const age = Math.max(0, now - ms);
  const low = gb < DISK_FLOOR_GB;
  const old = !d.local && age > REMOTE_DISK_MAX_AGE_MS;
  const why = [];
  if (low) why.push(`under ${DISK_FLOOR_GB} GB`);
  if (old) why.push(`the reading is old (${minutes(age)})`);
  return {
    ...base,
    state: low || old ? "stale" : "ok",
    ageMs: age,
    at: new Date(ms).toISOString(),
    value: `${Math.round(gb * 10) / 10} GB free`,
    detail: why.length
      ? why.join("; ")
      : d.local
        ? `measured now on ${localMachine ?? d.machine}`
        : `reported ${minutes(age)} ago`,
    source: d.local ? "statfs" : `fleet/disk-${d.machine}.json`,
  };
}

/** One row per scheduled job: stale on ok:false or when older than twice its interval. */
function jobRow(j, now) {
  const every = Number(j.everyMinutes);
  const hasInterval = Number.isFinite(every) && every > 0;
  const base = {
    id: `job-${j.id}`,
    label: `Job ${j.id}`,
    limitMs: hasInterval ? 2 * every * MIN : null,
  };
  const source = `fleet/jobs/${j.id}.json`;
  if (j.paused) {
    // A deliberate pause is not a failure: shown, never an alarm. The flag file says how to resume.
    const since = Date.parse(j.paused.since);
    const when = Number.isFinite(since)
      ? `${minutes(Math.max(0, now - since))} ago`
      : "(time unknown)";
    return {
      ...notMeasured(
        base,
        `paused ${when}${j.paused.reason ? `: ${j.paused.reason}` : ""}; delete fleet/jobs/${j.id}.paused to resume`,
      ),
      value: "paused",
      source: `fleet/jobs/${j.id}.paused`,
    };
  }
  if (j.missing) return notMeasured(base, `no record yet (${source})`);
  if (j.readError) return unreadable(base, source, j.readError);
  const at = j.finishedAt ?? j.at ?? null;
  const ms = at == null ? NaN : Date.parse(at);
  if (!Number.isFinite(ms)) return notMeasured(base, `${source}: no readable time`);
  if (now - ms < -MIN) return notMeasured(base, `${source}: its time is in the future`);
  const age = Math.max(0, now - ms);
  const why = [];
  if (j.ok === false) {
    const tail = j.tail ? `: ${String(j.tail).slice(0, 120)}` : "";
    why.push(`failed (exit ${j.exitCode ?? "?"}${j.timedOut ? ", timed out" : ""})${tail}`);
  }
  if (j.error) why.push(`error: ${String(j.error).slice(0, 160)}`);
  if (hasInterval && age > base.limitMs) why.push(`older than twice its ${every} min interval`);
  if (!why.length && !hasInterval) {
    // No interval means no limit to judge against: a good run of any age is not proof of health.
    return {
      ...notMeasured(
        base,
        `interval unknown (not in scripts/fleet/jobs.json); last good run ${minutes(age)} ago`,
      ),
      source,
    };
  }
  return {
    ...base,
    state: why.length ? "stale" : "ok",
    ageMs: age,
    at,
    value: `${minutes(age)} ago`,
    detail: why.length ? why.join("; ") : `every ${every} min`,
    source,
  };
}

/**
 * Pure. `inputs`: { heavySlot?, fleet?: { [name]: record|{readError}|null }, jobs?: [...], codeMap?, graph?,
 * disks?: [...], window?, visibility?, machine? }. Returns the rows in display order; a missing input is
 * "not measured".
 */
export function buildFreshness({ now, inputs = {} }) {
  const fleet = inputs.fleet ?? {};
  const rows = [];
  for (const def of FRESHNESS_ROWS) {
    const base = { id: def.id, label: def.label, limitMs: def.limitMs };
    if (def.kind === "queue") rows.push(queueRow(base, inputs.heavySlot, now));
    else if (def.kind === "window") {
      rows.push(windowRow(base, inputs.window, inputs.visibility, now));
    } else {
      const own = fleet[def.id];
      if (own) rows.push(ageRow(base, own, `fleet/${def.id}.json`, now));
      else if (def.fallback && inputs[def.fallback]) {
        const src =
          inputs[def.fallback].src ??
          (def.fallback === "codeMap" ? "code-map _meta.json" : "graphify-out/BUILT_AT");
        rows.push(ageRow(base, inputs[def.fallback], src, now));
      } else rows.push(notMeasured(base, `no source yet (fleet/${def.id}.json)`));
    }
  }
  for (const j of Array.isArray(inputs.jobs) ? inputs.jobs : []) rows.push(jobRow(j, now));
  const disks = Array.isArray(inputs.disks) ? inputs.disks : [];
  if (!disks.some((d) => d.local)) {
    rows.push(
      notMeasured(
        { id: "disk", label: `Free disk (${inputs.machine ?? "this machine"})`, limitMs: 0 },
        "free space not readable here",
      ),
    );
  }
  for (const d of disks) rows.push(diskRow(d, now, inputs.machine));
  return rows;
}

/** Pure. One warn alarm per stale row, in the snapshot's alarm shape; none for ok or not measured. */
export function freshnessAlarms(rows) {
  return (Array.isArray(rows) ? rows : [])
    .filter((r) => r.state === "stale")
    .map((r) => ({
      id: `freshness-stale:${r.id}`,
      kind: "freshness-stale",
      severity: "warn",
      message: `${r.label}: ${r.value}${r.detail ? ` (${r.detail})` : ""}`,
      suggest: null,
      item: null,
      lane: null,
      pr: null,
      branch: null,
      source: null,
    }));
}

/**
 * ~/.routeflow/fleet/<name>.json → the record with `at` set, { readError } when it exists but cannot be read, or null if absent. A record
 * with no time key at all takes the file's mtime; one whose time key is present but null keeps
 * at:null (never ran) — the mtime of a file the launcher rewrites on every failed run is not a time.
 */
export function readFleetFile(dir, name) {
  const file = join(dir, `${name}.json`);
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  let rec;
  try {
    rec = JSON.parse(text);
  } catch {
    return { readError: "not valid JSON" };
  }
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) {
    return { readError: "not a JSON object" };
  }
  const at = stampOf(rec);
  if (at) return { ...rec, at };
  if (hasTimeKey(rec)) return { ...rec, at: null, neverRan: true };
  try {
    return { ...rec, at: statSync(file).mtime.toISOString() };
  } catch {
    return { readError: "no time and no mtime" };
  }
}

/** L4's machine name (scripts/fleet/probe.mjs machineName): hosts[hostname] ?? default ?? "pc". */
export function fleetMachineName(config, host) {
  return config?.machine?.hosts?.[host] ?? config?.machine?.default ?? "pc";
}

const TICKET_RE = /^(\d+)-\d+-[^.]+\.json$/;

function readJsonOrNull(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** IO, never throws. Each input is null when its source is absent on this machine. */
export function readFreshnessInputs({
  env = process.env,
  home = homedir(),
  repoDir = null,
  specsDir = null,
  machine = null,
  visibility = null,
  hostname = osHostname(),
  platform = process.platform,
  machineName = null,
  statfs = statfsSync,
  now = Date.now(),
} = {}) {
  // The local disk is named as L4 names its disk file, so that file is not shown a second time.
  const fleetConfig = repoDir
    ? readJsonOrNull(join(repoDir, "scripts", "fleet", "config.json"))
    : null;
  const localName =
    machineName ?? (fleetConfig ? fleetMachineName(fleetConfig, hostname) : machine);
  const inputs = { fleet: {}, jobs: [], disks: [], machine: localName ?? machine, visibility };
  // push-check queue
  const slotDir = env.RF_HEAVY_SLOT_DIR || join(home, ".routeflow", "heavy-slot");
  try {
    const names = readdirSync(join(slotDir, "queue"));
    inputs.heavySlot = {
      tickets: names
        .map((n) => TICKET_RE.exec(n))
        .filter(Boolean)
        .map((m) => ({ queuedAtMs: Number(m[1]) })),
    };
  } catch {
    inputs.heavySlot = null;
  }
  // fleet records (lane L4)
  const fleetDir = env.RF_FLEET_DIR || join(home, ".routeflow", "fleet");
  for (const def of FRESHNESS_ROWS) {
    if (def.kind !== "fleet") continue;
    const rec = readFleetFile(fleetDir, def.id);
    if (rec) inputs.fleet[def.id] = rec;
  }
  // jobs: one record per job, intervals from the repo's jobs.json (this platform's jobs only)
  const defs = repoDir ? readJsonOrNull(join(repoDir, "scripts", "fleet", "jobs.json")) : null;
  const mine = Array.isArray(defs?.jobs)
    ? defs.jobs.filter((j) => j && (j.machine === "any" || j.machine === platform))
    : [];
  const every = new Map(mine.map((j) => [j.id, j.everyMinutes]));
  const seen = new Set();
  try {
    for (const n of readdirSync(join(fleetDir, "jobs"))) {
      const m = /^([A-Za-z0-9_.-]+)\.json$/.exec(n);
      if (!m) continue;
      const rec = readJsonOrNull(join(fleetDir, "jobs", n));
      seen.add(m[1]);
      inputs.jobs.push(
        rec && typeof rec === "object"
          ? { ...rec, id: rec.id ?? m[1], everyMinutes: every.get(rec.id ?? m[1]) ?? null }
          : { id: m[1], readError: "not valid JSON", everyMinutes: every.get(m[1]) ?? null },
      );
    }
  } catch {
    /* no jobs folder yet */
  }
  for (const j of mine) {
    if (!seen.has(j.id))
      inputs.jobs.push({ id: j.id, missing: true, everyMinutes: j.everyMinutes });
  }
  // jobs/<id>.paused (scripts/fleet/jobs.mjs readPause): since = its mtime, reason = its first line
  for (const j of inputs.jobs) {
    const f = join(fleetDir, "jobs", `${j.id}.paused`);
    try {
      const since = statSync(f).mtime.toISOString();
      const reason = readFileSync(f, "utf8").split("\n")[0].trim().slice(0, 200) || null;
      j.paused = { since, reason };
    } catch {
      /* not paused */
    }
  }
  try {
    for (const n of readdirSync(fleetDir)) {
      const m = /^disk-([A-Za-z0-9_.-]+)\.json$/.exec(n);
      if (!m || m[1] === localName || m[1] === machine) continue;
      const rec = readFleetFile(fleetDir, `disk-${m[1]}`);
      if (rec?.readError) inputs.disks.push({ machine: m[1], readError: rec.readError });
      else if (rec) {
        inputs.disks.push({ machine: rec.machine ?? m[1], freeGb: rec.freeGb, at: rec.at });
      }
    }
  } catch {
    /* no fleet folder yet */
  }
  // this machine's disk
  try {
    const s = statfs(home);
    const free = Number(BigInt(s.bavail) * BigInt(s.bsize));
    inputs.disks.unshift({
      machine: localName ?? machine ?? "this machine",
      freeGb: free / 1024 ** 3,
      at: new Date(now).toISOString(),
      local: true,
    });
  } catch {
    /* not readable here */
  }
  // code map and graph stamps in the repo
  if (repoDir) {
    const meta = readJsonOrNull(join(repoDir, ".claude", "code-map", "_meta.json"));
    if (meta) {
      // the job's own stamp first: since #4778 the top-level generatedAt moves only on a hand landing
      const job = stampOf(meta.generated);
      const hand = stampOf(meta);
      if (job) inputs.codeMap = { at: job, src: "code-map _meta.json generated.generatedAt" };
      else if (hand)
        inputs.codeMap = { at: hand, src: "code-map _meta.json generatedAt (hand landing)" };
      else inputs.codeMap = { readError: "no generatedAt" };
    } else inputs.codeMap = null;
    try {
      inputs.graph = {
        at: statSync(join(repoDir, "graphify-out", "BUILT_AT")).mtime.toISOString(),
      };
    } catch {
      inputs.graph = null;
    }
  }
  // public window (the watchdog's record in the specs clone)
  if (specsDir) inputs.window = readJsonOrNull(join(specsDir, "ops", "visibility-window.json"));
  return inputs;
}
