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
// A required check with no run at all on a commit (commits from before this probe's PR, or a run
// superseded in ci.yml's master queue) is "missing", read as pending; such a commit never counts as
// settled. Missing on MISSING_RED_AFTER (3) consecutive commits from the head is RED (R-442).

import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REQUIRED = ["Verify", "Parity", "tool-tests", "light-check"];
const LOOKBACK = 5;
export const MISSING_RED_AFTER = 3;
const OK = new Set(["success"]);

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
    // Verify and Parity skipped by their `if:`. Ignoring skips can only leave a check missing
    // (pending), never make it green.
    const latest = runs
      .filter((r) => r.name === name && r.conclusion !== "skipped")
      .sort(
        (a, b) =>
          String(b.started_at || "").localeCompare(String(a.started_at || "")) || b.id - a.id,
      )[0];
    if (!latest) waiting.push(`${name} (missing)`);
    else if (latest.status !== "completed") waiting.push(`${name} (${latest.status})`);
    else if (!OK.has(latest.conclusion)) failing.push(`${name} (${latest.conclusion})`);
  }
  const state = failing.length ? "red" : waiting.length ? "pending" : "green";
  return { state, failing, waiting };
}

/** The probe. `gh(args)` returns parsed JSON for `gh api <path>`. */
export function masterGreen({ repo, gh }) {
  const commits = gh(`repos/${repo}/commits?sha=master&per_page=${LOOKBACK}`);
  if (!Array.isArray(commits) || commits.length === 0) throw new Error("no master commits read");
  const rows = [];
  for (const c of commits) {
    const runs = gh(`repos/${repo}/commits/${c.sha}/check-runs?per_page=100`).check_runs ?? [];
    const row = { sha: c.sha, pr: prOf(c.commit?.message), ...commitState(runs) };
    rows.push(row);
    if (row.state !== "pending") break; // the newest settled commit is enough
  }
  const head = rows[0];
  const settled = rows.find((r) => r.state !== "pending") ?? null;
  // R-442: a check missing on MISSING_RED_AFTER consecutive commits from the head is not "still
  // coming": its workflow never started (a trigger, filter or concurrency fault). That is red.
  const neverRan = REQUIRED.filter(
    (name) =>
      rows.length >= MISSING_RED_AFTER &&
      rows.slice(0, MISSING_RED_AFTER).every((r) => r.waiting.includes(`${name} (missing)`)),
  );
  if (neverRan.length) {
    const failing = [
      ...head.failing,
      ...neverRan.map((n) => `${n} (missing on the last ${MISSING_RED_AFTER} master commits)`),
    ];
    return { state: "red", head: { ...head, state: "red", failing }, lastSettled: settled };
  }
  const state = head.state === "pending" && settled?.state === "red" ? "red" : head.state;
  return { state, head, lastSettled: settled };
}

function describe(res) {
  const at = (r) => `${r.sha.slice(0, 10)}${r.pr ? ` (#${r.pr})` : ""}`;
  if (res.state === "green") return `master-green: GREEN at ${at(res.head)}`;
  if (res.state === "pending")
    return `master-green: PENDING at ${at(res.head)}: ${res.head.waiting.join(", ")}${res.lastSettled ? `; last settled ${at(res.lastSettled)} green` : "; no settled commit in the last 5"}`;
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
