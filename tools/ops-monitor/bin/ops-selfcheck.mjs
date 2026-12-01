#!/usr/bin/env node
// Self-check: what the local Ops monitor shows vs ground truth, run by the fleet scheduler every
// 15 minutes. Ground truth: `git ls-remote` (master sha), `gh` (open PRs + head shas, visibility),
// `node scripts/heavy-slot.mjs status` (live push queue), statfs (free disk) and this machine's
// session status files. A difference must show in two passes 90 s apart (a push between two polls
// is not drift). Drift is RED: the job record turns the Freshness panel row stale, which raises the
// `freshness-stale` alarm on the board. Details go to <opsHome>/selfcheck.json.
// One line out; exit 0 = ok, 1 = drift or monitor unreachable.
// usage: ops-selfcheck.mjs --machine <ops machine id> [--url http://127.0.0.1:4317] [--confirm-sec 90]
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GITHUB_REPO, REPO_ROOT, loadConfig, machineId, opsHome } from "../lib/config.mjs";

const MAX_SNAPSHOT_AGE_MS = 180_000;
const SESSION_LAG_MS = 5 * 60_000; // status-sync runs every 2 min, the specs pull every 30 s
const SESSION_WINDOW_MS = 60 * 60_000;
const GB = 1024 ** 3;

/** Live waiters in `heavy-slot status` output; null when the output says nothing. */
export function parseQueue(text) {
  const t = String(text ?? "");
  if (!t.trim()) return null;
  return t.split(/\r?\n/).filter((l) => /^queue \d+ of \d+( \(priority\))?:/.test(l)).length;
}

const short = (s) => (typeof s === "string" ? s.slice(0, 10) : String(s));

/** Pure: [{ field, shown, truth }] for every shown value that disagrees with ground truth. */
export function compare(snap, truth, now) {
  const out = [];
  const add = (field, shown, t) => out.push({ field, shown, truth: t });
  const gen = Date.parse(snap?.generatedAt ?? "");
  if (!Number.isFinite(gen) || now - gen > MAX_SNAPSHOT_AGE_MS)
    add("snapshot-age", snap?.generatedAt ?? "none", `under ${MAX_SNAPSHOT_AGE_MS / 60_000} min`);

  if (truth.masterSha && snap?.ci?.master?.sha !== truth.masterSha)
    add("master-sha", short(snap?.ci?.master?.sha), short(truth.masterSha));
  if (truth.visibility && snap?.ci?.visibility !== truth.visibility)
    add("visibility", snap?.ci?.visibility ?? "none", truth.visibility);

  if (Array.isArray(truth.openPrs)) {
    const shown = new Map((snap?.prs?.open ?? []).map((p) => [p.number, p.headSha]));
    const real = new Map(truth.openPrs.map((p) => [p.number, p.headSha]));
    for (const [n, sha] of real) {
      if (!shown.has(n)) add(`pr-missing #${n}`, "absent", "open");
      else if (shown.get(n) !== sha) add(`pr-head #${n}`, short(shown.get(n)), short(sha));
    }
    for (const n of shown.keys()) if (!real.has(n)) add(`pr-not-open #${n}`, "open", "not open");
  }

  const row = (id) => (snap?.freshness ?? []).find((r) => r.id === id);
  if (Number.isInteger(truth.queue)) {
    const v = row("push-queue")?.value;
    const shown = v === "empty" ? 0 : Number(/^(\d+) waiting/.exec(v ?? "")?.[1] ?? NaN);
    if (!Number.isFinite(shown) || Math.abs(shown - truth.queue) > 1)
      add("push-queue", v ?? "absent", `${truth.queue} waiting`);
  }
  if (Number.isFinite(truth.diskGb)) {
    const v = row("disk")?.value;
    const shown = Number(/^([\d.]+) GB free/.exec(v ?? "")?.[1] ?? NaN);
    if (!Number.isFinite(shown) || Math.abs(shown - truth.diskGb) > 2)
      add("disk", v ?? "absent", `${truth.diskGb.toFixed(0)} GB free`);
  }

  if (Array.isArray(truth.sessions)) {
    const seen = new Map(
      (snap?.machines ?? []).map((m) => [m.session, Date.parse(m.lastActiveAt)]),
    );
    for (const s of truth.sessions) {
      const at = Date.parse(s.lastActiveAt);
      if (s.machine !== snap?.machine || !Number.isFinite(at)) continue;
      if (now - at > SESSION_WINDOW_MS || now - at < SESSION_LAG_MS) continue;
      const shownAt = seen.get(s.sessionId);
      if (!(shownAt >= at - SESSION_LAG_MS))
        add(
          `session ${s.sessionId}`,
          shownAt ? new Date(shownAt).toISOString() : "absent",
          s.lastActiveAt,
        );
    }
  }
  return out;
}

/** Drift present in both passes with the same truth. */
export function confirmed(first, second) {
  const key = (d) => `${d.field}\u0000${d.truth}`;
  const again = new Set(second.map(key));
  return first.filter((d) => again.has(key(d)));
}

const describe = (d) => `${d.field} shows ${d.shown}, truth ${d.truth}`;

/** One self-check. Every effect goes through `deps`. */
export async function runSelfcheck(deps) {
  const pass = async () => {
    const snap = await deps.snapshot();
    return snap ? compare(snap, await deps.truth(), deps.now()) : null;
  };
  const first = await pass();
  if (!first) return finish(deps, false, "monitor unreachable", []);
  if (!first.length) return finish(deps, true, "no drift", []);
  await deps.wait();
  const second = await pass();
  if (!second) return finish(deps, false, "monitor unreachable", []);
  const drift = confirmed(first, second);
  if (!drift.length)
    return finish(deps, true, "no drift (a passing difference cleared)", [], first);
  const head = drift.slice(0, 3).map(describe).join("; ");
  const more = drift.length > 3 ? ` (+${drift.length - 3} more)` : "";
  return finish(deps, false, `${drift.length} drift: ${head}${more}`, drift);
}

function finish(deps, ok, line, drift, cleared = []) {
  deps.write({ at: new Date(deps.now()).toISOString(), ok, line, drift, cleared });
  return { ok, line };
}

// ── IO ────────────────────────────────────────────────────────────────────────────────────────
const run = (cmd, args) => {
  try {
    return execFileSync(cmd, args, {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 60_000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
};

function readSessions(home) {
  try {
    return readdirSync(join(home, "status"))
      .filter((f) => f.endsWith(".json") && !f.startsWith("."))
      .map((f) => {
        try {
          return JSON.parse(readFileSync(join(home, "status", f), "utf8"));
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return null;
  }
}

async function groundTruth(home) {
  const ls = run("git", ["ls-remote", "origin", "refs/heads/master"]);
  const prs = run("gh", [
    ...["pr", "list", "--repo", GITHUB_REPO, "--state", "open", "--limit", "200"],
    ...["--json", "number,headRefOid"],
  ]);
  const vis = run("gh", ["repo", "view", GITHUB_REPO, "--json", "visibility", "-q", ".visibility"]);
  const slot = run(process.execPath, [join(REPO_ROOT, "scripts", "heavy-slot.mjs"), "status"]);
  let diskGb = null;
  try {
    const s = statfsSync(homedir());
    diskGb = (Number(s.bavail) * Number(s.bsize)) / GB;
  } catch {
    // not measured
  }
  let openPrs = null;
  try {
    openPrs = JSON.parse(prs).map((p) => ({ number: p.number, headSha: p.headRefOid }));
  } catch {
    // not measured
  }
  return {
    masterSha: /^([0-9a-f]{40})\s/.exec(ls ?? "")?.[1] ?? null,
    visibility: vis?.trim() || null,
    openPrs,
    queue: parseQueue(slot),
    diskGb,
    sessions: readSessions(home),
  };
}

function flags(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++)
    if (argv[i].startsWith("--")) o[argv[i].slice(2)] = argv[i + 1];
  return o;
}

export async function main(argv = process.argv.slice(2)) {
  const o = flags(argv);
  const url = o.url ?? "http://127.0.0.1:4317";
  const home = opsHome();
  const here = machineId(loadConfig());
  if (o.machine && o.machine !== here) {
    console.log(`OK ops-selfcheck: not the monitor machine (${here}; monitor is ${o.machine})`);
    return 0;
  }
  const r = await runSelfcheck({
    now: () => Date.now(),
    snapshot: async () => {
      try {
        const res = await fetch(`${url}/api/snapshot`, { signal: AbortSignal.timeout(15_000) });
        return res.ok ? await res.json() : null;
      } catch {
        return null;
      }
    },
    truth: () => groundTruth(home),
    wait: () => new Promise((ok) => setTimeout(ok, Number(o["confirm-sec"] ?? 90) * 1000)),
    write: (rec) => {
      mkdirSync(home, { recursive: true });
      const file = join(home, "selfcheck.json");
      writeFileSync(`${file}.tmp`, `${JSON.stringify(rec, null, 2)}\n`);
      renameSync(`${file}.tmp`, file);
    },
  });
  console.log(`${r.ok ? "OK" : "RED"} ops-selfcheck: ${r.line}`);
  return r.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
