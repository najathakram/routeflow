// master-green.mjs: is master green? The probe the merge desk reads before it merges (ci.yml rule 3,
// OPPORTUNITIES row 5, 2026-11-30). Every master push runs the cross-cutting lanes (ci.yml `Verify` +
// `Parity`), `tool-tests` and `light-check`; this reads those check runs on the newest master commits.
//
//   node scripts/ci/master-green.mjs [--repo owner/name] [--json]
//
// Exit 0 green or pending (the line says which), 1 red, 2 the probe failed: the fleet job runner reads
// 0 as ok and 1 as red. Pending = the head is still running and the last settled commit is green.
// Red means: stop merging. The report names the master commit and the PR its squash title carries.
// Pending with a red last-settled commit is red: a newer run that has not finished does not clear it.
//
// The NEWEST commit with a finished result decides. ci.yml's master concurrency group (cancel-in-progress
// false) keeps one pending run, so merges a few minutes apart supersede it: that push run ends
// `cancelled`, before its jobs start (no check runs: "missing") or with them cancelled. Nothing failed,
// and the next run that finishes tests a later master containing that commit: it COVERS it. So a
// cancelled or missing check is no verdict (like a skipped one), never red and never settled.
// RED stays for a real failure, and for a stall: nothing finished on master for more than
// STALE_RED_AFTER_MIN since the later of the last finish and the first unsettled merge. That clock
// replaces R-442's "missing on 3 commits" rule, which a busy queue tripped with nothing wrong (12-02).

import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

// "Replay migrations on a fresh database" is db-migrations.yml's job name: since W-1972 that lane runs on every
// master push, so a DB spec left red by a change no PR path filter listed (#5457) turns master red here.
export const REQUIRED = [
  "Verify",
  "Parity",
  "tool-tests",
  "light-check",
  "Replay migrations on a fresh database",
];
// Commits read at most (one check-runs call each, stopping at the first settled one).
export const LOOKBACK = 10;
export const STALE_RED_AFTER_MIN = 60;
// A check that became required after older commits were merged. A commit owes the run only when the workflow
// file AT THAT COMMIT has a push trigger on master (hasPushTrigger): older commits, merged before the lane ran
// on push, have none and are waived. A commit that owes the run and has none is pending, then red once the
// allowance passes, so a push trigger that never fires or a lane that dies can never read green (W-1972, F7/F8).
// Reading the file replaces a fixed date, which went wrong when other PRs merged before this one landed.
// `allowanceMin` is the check's own stall allowance: the replay lane takes 25-50 min and a train can queue one
// more run behind it, so the shared 60 min clock would trip red with nothing failing.
export const LATE_REQUIRED = {
  "Replay migrations on a fresh database": {
    workflow: ".github/workflows/db-migrations.yml",
    allowanceMin: 120,
  },
};

/** True when the workflow text has `on: push: branches: [..master..]` (comment lines ignored). */
export function hasPushTrigger(text) {
  const bare = String(text ?? "")
    .split("\n")
    .filter((l) => !/^\s*#/.test(l))
    .join("\n");
  const push = /^ {2}push:\n((?: {4}.*\n)*)/m.exec(`${bare}\n`);
  return (
    !!push &&
    /^ {4}branches:\s*(\[[^\]]*\bmaster\b|\n(?: {6}- .*\n)*? {6}- ["']?master\b)/m.test(push[1])
  );
}
const OK = new Set(["success"]);
// Conclusions that are not a verdict on the code: an `if:`-skipped job, or a superseded/cancelled run.
const NO_VERDICT = new Set(["skipped", "cancelled"]);

/** The PR number a squash-merge title ends with: "feat(x): y (#4618)" -> 4618. */
export function prOf(message) {
  const m = /\(#(\d+)\)\s*$/.exec(String(message || "").split("\n")[0]);
  return m ? Number(m[1]) : null;
}

/** One commit's verdict from its check runs: { state: green|red|pending, failing, waiting }. */
export function commitState(runs, required = REQUIRED) {
  const failing = [];
  const waiting = [];
  for (const name of required) {
    // GitHub keeps every attempt; the newest run of a name is the one that counts. A SKIPPED run is not
    // a verdict: ci.yml's deploy-driven run (deployment_status) lands on the same master sha with
    // Verify and Parity skipped by their `if:`. Nor is a CANCELLED one: a push run superseded in
    // ci.yml's master queue. Ignoring them can only leave a check waiting (pending), never make it
    // green; a later finished commit covers it, and the stall clock bounds the wait.
    const attempts = runs.filter((r) => r.name === name);
    const latest = attempts
      .filter((r) => !NO_VERDICT.has(r.conclusion))
      .sort(
        (a, b) =>
          String(b.started_at || "").localeCompare(String(a.started_at || "")) || b.id - a.id,
      )[0];
    if (!latest)
      waiting.push(
        `${name} (${attempts.some((r) => r.conclusion === "cancelled") ? "cancelled" : "missing"})`,
      );
    else if (latest.status !== "completed") waiting.push(`${name} (${latest.status})`);
    else if (!OK.has(latest.conclusion)) failing.push(`${name} (${latest.conclusion})`);
  }
  const state = failing.length ? "red" : waiting.length ? "pending" : "green";
  return { state, failing, waiting };
}

/** When a commit's required checks last finished with a verdict (ms), or -Infinity. */
function lastFinish(runs, required = REQUIRED) {
  const t = runs
    .filter(
      (r) => required.includes(r.name) && r.status === "completed" && !NO_VERDICT.has(r.conclusion),
    )
    .map((r) => Date.parse(r.completed_at ?? ""))
    .filter(Number.isFinite);
  return t.length ? Math.max(...t) : -Infinity;
}

/** The probe. `gh(args)` returns parsed JSON for `gh api <path>`; `now` (ms) is for tests. */
export function masterGreen({ repo, gh, now = Date.now() }) {
  const commits = gh(`repos/${repo}/commits?sha=master&per_page=${LOOKBACK}`);
  if (!Array.isArray(commits) || commits.length === 0) throw new Error("no master commits read");
  const rows = [];
  // Does the commit's own workflow file run the lane on a master push? One read per sha. A failed or
  // undecodable read counts as "owes the run" (fail closed): never waive on what could not be read.
  const owed = new Map();
  const owesRun = (sha, { workflow }) => {
    if (!owed.has(sha)) {
      let trigger = true;
      try {
        const f = gh(`repos/${repo}/contents/${workflow}?ref=${sha}`);
        if (f?.encoding === "base64" && typeof f.content === "string")
          trigger = hasPushTrigger(Buffer.from(f.content, "base64").toString("utf8"));
      } catch {
        /* fail closed */
      }
      owed.set(sha, trigger);
    }
    return owed.get(sha);
  };
  for (const c of commits) {
    const mergedAt = Date.parse(c.commit?.committer?.date ?? "");
    if (!Number.isFinite(mergedAt)) throw new Error(`no committer date on master commit ${c.sha}`);
    const runs = gh(`repos/${repo}/commits/${c.sha}/check-runs?per_page=100`).check_runs ?? [];
    const required = REQUIRED.filter((n) => !LATE_REQUIRED[n] || owesRun(c.sha, LATE_REQUIRED[n]));
    const row = { sha: c.sha, pr: prOf(c.commit?.message), ...commitState(runs, required) };
    rows.push(row);
    if (row.state !== "pending") {
      row.finishedAt = lastFinish(runs, required);
      break; // the newest settled commit decides
    }
    row.mergedAt = mergedAt;
  }
  const head = rows[0];
  const settled = rows.find((r) => r.state !== "pending") ?? null;
  const strip = ({ mergedAt: _m, finishedAt: _f, ...r }) => r; // the clock's inputs stay internal
  const out = (state, h = head) => ({
    state,
    head: strip(h),
    lastSettled: settled && strip(settled),
  });
  // A real failure on the newest finished commit is red; a newer run that has not finished does not
  // clear it. A green head is green.
  if (settled?.state === "red") return out("red");
  if (head.state === "green") return out("green");
  // The head is waiting (queued, running, cancelled or missing): covered by the newest finished commit,
  // unless nothing has finished for too long. The clock starts at the later of the last finish and the
  // first unsettled merge, so a quiet master that just took a merge is not stale, and a busy queue whose
  // runs keep finishing is not either.
  const firstUnsettled = Math.min(
    ...rows.filter((r) => r.state === "pending").map((r) => r.mergedAt),
  );
  const since = Math.max(firstUnsettled, settled?.finishedAt ?? -Infinity);
  const mins = Math.floor((now - since) / 60_000);
  // Per-check allowance: the shortest one among the checks the head waits on, so a stalled shared check
  // still trips at 60 min and only a head waiting on the replay lane alone gets its longer window.
  const allowance = Math.min(
    ...head.waiting.map(
      (w) => LATE_REQUIRED[w.replace(/ \(\w+\)$/, "")]?.allowanceMin ?? STALE_RED_AFTER_MIN,
    ),
  );
  if (mins > allowance) {
    const failing = [
      `no finished run on master for ${mins} min (over ${allowance}; waiting: ${head.waiting.join(", ")})`,
    ];
    return out("red", { ...head, state: "red", failing });
  }
  return out("pending");
}

function describe(res) {
  const at = (r) => `${r.sha.slice(0, 10)}${r.pr ? ` (#${r.pr})` : ""}`;
  if (res.state === "green") return `master-green: GREEN at ${at(res.head)}`;
  if (res.state === "pending")
    return `master-green: PENDING at ${at(res.head)}: ${res.head.waiting.join(", ")}${res.lastSettled ? `; last settled ${at(res.lastSettled)} green` : `; no settled commit in the last ${LOOKBACK}`}`;
  const red = res.head.state === "red" ? res.head : res.lastSettled;
  return `master-green: RED at ${at(red)}: ${red.failing.join(", ")}. Stop merging; the last merged PR is ${res.head.pr ? `#${res.head.pr}` : "unknown"}.`;
}

export const EXIT = { green: 0, red: 1, pending: 0 };

// The shared GitHub REST limit (5000/h for every session on the machine) was drained once; a drained probe
// read as "failed", which the fleet shows red. It reads rate_limit first (that read is free) and, below the
// floor, says master is unknown instead of spending the last calls. Exit 3: never 1 (red master) and never 2
// (probe failed: still RED on the fleet light); scripts/fleet/jobs.json lists 3 in master-green's amberExitCodes,
// so the fleet light shows AMBER, not RED. Exit 0 would hide a real red for an hour, so it is not used.
export const RATE_FLOOR = 100;
export const RATE_EXIT = 3;

/** null = go ahead, else the line to print. A failed or odd rate read never blocks the probe. */
export function rateRefusal(gh, floor = RATE_FLOOR) {
  try {
    const core = gh("rate_limit")?.resources?.core;
    if (!core || !Number.isFinite(core.remaining) || core.remaining >= floor) return null;
    const reset = Number.isFinite(core.reset) ? new Date(core.reset * 1000).toISOString() : "later";
    return `master-green: GitHub REST core has ${core.remaining} left (floor ${floor}), resets ${reset}; master state unknown, not probing`;
  } catch {
    return null;
  }
}

function main(argv) {
  const flag = (n) => {
    const i = argv.indexOf(n);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const gh = (p) =>
    JSON.parse(execFileSync("gh", ["api", p], { encoding: "utf8", maxBuffer: 1 << 26 }));
  try {
    const repo =
      flag("--repo") ||
      process.env.GITHUB_REPOSITORY ||
      execFileSync("gh", ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"], {
        encoding: "utf8",
      }).trim();
    const refused = rateRefusal(gh);
    if (refused) return (console.error(refused), RATE_EXIT);
    const res = masterGreen({ repo, gh });
    console.log(argv.includes("--json") ? JSON.stringify(res) : describe(res));
    return EXIT[res.state];
  } catch (e) {
    console.error(`master-green: probe failed: ${e instanceof Error ? e.message : e}`);
    return 2;
  }
}

export { describe };

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.exit(main(process.argv.slice(2)));
}
