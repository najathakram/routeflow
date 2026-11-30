// L5b: the freshness panel. One row per routine with its age and a limit. A row whose source does
// not exist yet (or cannot be read) is "not measured", never a stale green.
//
// Sources, all read-only:
//   push-check queue     <RF_HEAVY_SLOT_DIR or ~/.routeflow/heavy-slot>/queue/<ms>-<pid>-<rand>.json
//                        (scripts/lib/heavy-slot.mjs writes them; the age comes from the NAME's ms,
//                        as heavy-slot itself does). The monitor's Docker image holds only
//                        tools/ops-monitor, so it reads the folder instead of importing that lib.
//   fleet records        ~/.routeflow/fleet/<name>.json (lane L4 writes them). The time is the first of
//                        at / ts / updatedAt / endedAt / generatedAt, else the file's mtime.
//                        Names read here: scheduler-heartbeat, merge-desk, owner-ask, code-map, graph,
//                        and disk-<machine> ({ machine, freeGb, at }) for the other machines.
//   code map             <repo>/.claude/code-map/_meta.json generatedAt (a fleet code-map record wins)
//   graph                <repo>/graphify-out/BUILT_AT mtime (a fleet graph record wins)
//   this machine's disk  fs.statfsSync(home)
//   public window        <specs clone>/ops/visibility-window.json { openedAt, deadline }
//                        (scripts/visibility-watchdog.mjs publishes it), with the repo visibility.
// buildFreshness is pure; readFreshnessInputs does the IO and never throws.
import { readFileSync, readdirSync, statSync, statfsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const MIN = 60_000;
const HOUR = 60 * MIN;
export const DISK_FLOOR_GB = 10;
export const REMOTE_DISK_MAX_AGE_MS = 30 * MIN;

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
  for (const k of ["at", "ts", "updatedAt", "endedAt", "generatedAt"]) {
    if (typeof rec[k] === "string" && rec[k]) return rec[k];
  }
  return null;
}

function minutes(ms) {
  if (ms < HOUR) return `${Math.round(ms / MIN)} min`;
  if (ms < 48 * HOUR) return `${Math.round((ms / HOUR) * 10) / 10} h`;
  return `${Math.round(ms / (24 * HOUR))} d`;
}

const notMeasured = (base, detail) => ({
  ...base,
  state: "not-measured",
  ageMs: null,
  at: null,
  value: "not measured",
  detail,
});

/** A row from a record with a time: ok within the limit, stale past it, not measured if unreadable. */
function ageRow(base, rec, source, now) {
  if (!rec) return notMeasured(base, `no source yet (${source})`);
  if (rec.error) return notMeasured(base, `${source}: ${rec.error}`);
  const at = rec.at ?? null;
  const ms = at == null ? NaN : Date.parse(at);
  if (!Number.isFinite(ms)) return notMeasured(base, `${source}: no readable time`);
  const ageMs = now - ms;
  if (ageMs < -MIN) return notMeasured(base, `${source}: its time is in the future`);
  const age = Math.max(0, ageMs);
  const stale = age > base.limitMs;
  return {
    ...base,
    state: stale ? "stale" : "ok",
    ageMs: age,
    at,
    value: `${minutes(age)} ago`,
    detail: stale
      ? `older than the ${minutes(base.limitMs)} limit`
      : `limit ${minutes(base.limitMs)}`,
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
  if (!Number.isFinite(deadline))
    return notMeasured(base, "the window record has no readable deadline");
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
  const isPublic = String(visibility ?? "").toUpperCase() === "PUBLIC";
  return {
    ...base,
    state: isPublic ? "stale" : "ok",
    ageMs: -left,
    at: win.deadline,
    value: isPublic ? `${minutes(-left)} past the deadline` : "closed",
    detail: isPublic
      ? "the repo is still PUBLIC past its window"
      : `deadline ${win.deadline} passed`,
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
  const gb = Number(d.freeGb);
  if (!Number.isFinite(gb)) return notMeasured(base, `no readable free space for ${d.machine}`);
  const ms = d.local ? now : Date.parse(d.at ?? "");
  if (!Number.isFinite(ms)) return notMeasured(base, `disk-${d.machine}.json: no readable time`);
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

/**
 * Pure. `inputs`: { heavySlot?, fleet?: { [name]: {at}|{error}|null }, codeMap?, graph?, disks?: [...],
 * window?, visibility?, machine? }. Returns the rows in display order; a missing input is "not measured".
 */
export function buildFreshness({ now, inputs = {} }) {
  const fleet = inputs.fleet ?? {};
  const rows = [];
  for (const def of FRESHNESS_ROWS) {
    const base = { id: def.id, label: def.label, limitMs: def.limitMs };
    if (def.kind === "queue") rows.push(queueRow(base, inputs.heavySlot, now));
    else if (def.kind === "window")
      rows.push(windowRow(base, inputs.window, inputs.visibility, now));
    else {
      const own = fleet[def.id];
      if (own) rows.push(ageRow(base, own, `fleet/${def.id}.json`, now));
      else if (def.fallback && inputs[def.fallback]) {
        const src = def.fallback === "codeMap" ? "code-map _meta.json" : "graphify-out/BUILT_AT";
        rows.push(ageRow(base, inputs[def.fallback], src, now));
      } else rows.push(notMeasured(base, `no source yet (fleet/${def.id}.json)`));
    }
  }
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

/** ~/.routeflow/fleet/<name>.json → { at } (mtime when it has no time field), { error }, or null if absent. */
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
    return { error: "not valid JSON" };
  }
  const at = stampOf(rec);
  if (at) return { ...rec, at };
  try {
    return { ...rec, at: statSync(file).mtime.toISOString() };
  } catch {
    return { error: "no time and no mtime" };
  }
}

const TICKET_RE = /^(\d+)-\d+-[^.]+\.json$/;

/** IO, never throws. Each input is null when its source is absent on this machine. */
export function readFreshnessInputs({
  env = process.env,
  home = homedir(),
  repoDir = null,
  specsDir = null,
  machine = null,
  visibility = null,
  statfs = statfsSync,
  now = Date.now(),
} = {}) {
  const inputs = { fleet: {}, disks: [], machine, visibility };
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
  try {
    for (const n of readdirSync(fleetDir)) {
      const m = /^disk-([A-Za-z0-9_.-]+)\.json$/.exec(n);
      if (!m || m[1] === machine) continue;
      const rec = readFleetFile(fleetDir, `disk-${m[1]}`);
      if (rec && !rec.error)
        inputs.disks.push({ machine: rec.machine ?? m[1], freeGb: rec.freeGb, at: rec.at });
    }
  } catch {
    /* no fleet folder yet */
  }
  // this machine's disk
  try {
    const s = statfs(home);
    const free = Number(BigInt(s.bavail) * BigInt(s.bsize));
    inputs.disks.unshift({
      machine: machine ?? "this machine",
      freeGb: free / 1024 ** 3,
      at: new Date(now).toISOString(),
      local: true,
    });
  } catch {
    /* not readable here */
  }
  // code map and graph stamps in the repo
  if (repoDir) {
    try {
      const meta = JSON.parse(
        readFileSync(join(repoDir, ".claude", "code-map", "_meta.json"), "utf8"),
      );
      const at = stampOf(meta);
      inputs.codeMap = at ? { at } : { error: "no generatedAt" };
    } catch {
      inputs.codeMap = null;
    }
    try {
      inputs.graph = {
        at: statSync(join(repoDir, "graphify-out", "BUILT_AT")).mtime.toISOString(),
      };
    } catch {
      inputs.graph = null;
    }
  }
  // public window (the watchdog's record in the specs clone)
  if (specsDir) {
    try {
      inputs.window = JSON.parse(
        readFileSync(join(specsDir, "ops", "visibility-window.json"), "utf8"),
      );
    } catch {
      inputs.window = null;
    }
  }
  return inputs;
}
