#!/usr/bin/env node
// Replay (infra-l1 item 8, NOT switched on): over the last N merged PRs on origin/master, compare the affected
// scope scripts/lib/verify-scope.mjs computes with Turbo's own affected filter (`--filter=...[C^...C]`) and print
// every case where ours would have left out a package whose tests Turbo says the change reaches. The owner
// decides from this output whether verify-scope's hand-kept graph can be replaced by Turbo's filter.
//
//   node scripts/verify-affected-replay.mjs [--n 100] [--turbo <turbo binary>]
//
// Approximation, stated in the output: both sides read TODAY's workspace graph and turbo.json, not the graph at
// each commit. Read-only: git log / git diff / turbo --dry=json, nothing written.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { computeScope, loadWorkspaces } from "./lib/verify-scope.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Pure. Packages Turbo would test that our scope leaves out. A full-mode decision misses nothing. */
export function scopeMisses(ours, turboTestPkgs) {
  if (!ours || ours.mode !== "scoped") return [];
  const have = new Set(ours.workspaces);
  return [...new Set(turboTestPkgs)].filter((p) => !have.has(p)).sort();
}

/** Pure. Package names with a `test` task in a `turbo run test --dry=json` document. */
export function turboTestPackages(dryJson) {
  const tasks = Array.isArray(dryJson?.tasks) ? dryJson.tasks : [];
  return [
    ...new Set(
      tasks
        .filter(
          (t) =>
            t.task === "test" && t.package && t.package !== "//" && t.command !== "<NONEXISTENT>",
        )
        .map((t) => t.package),
    ),
  ].sort();
}

/** Pure. One summary over replay rows { sha, mode, misses, error }. */
export function summarize(rows) {
  const checked = rows.filter((r) => !r.error);
  const missed = checked.filter((r) => r.misses.length > 0);
  return {
    checked: checked.length,
    errors: rows.length - checked.length,
    full: checked.filter((r) => r.mode === "full").length,
    scoped: checked.filter((r) => r.mode === "scoped").length,
    misses: missed.length,
  };
}

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...opts,
  });
  return r.status === 0 ? r.stdout : null;
}

export function replay({ n = 100, turbo = "npx turbo", run = sh, log = console.log } = {}) {
  const shas = (
    run("git", ["log", "--first-parent", "--format=%H", "-n", String(n), "origin/master"]) ?? ""
  )
    .split("\n")
    .filter(Boolean);
  const workspaces = loadWorkspaces(ROOT);
  const rows = [];
  for (const sha of shas) {
    const diff = run("git", ["diff", "--name-only", "--no-renames", `${sha}^`, sha]);
    if (diff === null) {
      rows.push({ sha, error: "git diff failed" });
      continue;
    }
    const ours = computeScope(diff.split("\n").filter(Boolean), workspaces);
    const out = run(turbo, ["run", "test", "--dry=json", `--filter=...[${sha}^...${sha}]`], {
      shell: true,
    });
    let dry = null;
    try {
      dry = out === null ? null : JSON.parse(out.slice(out.indexOf("{")));
    } catch {
      dry = null;
    }
    if (!dry) {
      rows.push({ sha, error: "turbo dry-run failed" });
      continue;
    }
    const misses = scopeMisses(ours, turboTestPackages(dry));
    rows.push({ sha, mode: ours.mode, misses });
    if (misses.length)
      log(
        `MISS ${sha.slice(0, 10)}  ours=${(ours.workspaces ?? []).join(",")}  missed=${misses.join(",")}`,
      );
  }
  const s = summarize(rows);
  log(
    `replay: ${s.checked} merged PRs checked (${s.full} full, ${s.scoped} scoped), ${s.misses} with a miss, ` +
      `${s.errors} not computable. Both sides use today's workspace graph and turbo.json.`,
  );
  // Only scoped decisions can miss anything: this is the real sample size.
  log(`scoped sample: ${s.scoped}`);
  return { rows, summary: s };
}

/** Pure. 2 = a miss, 1 = the replay proves nothing (errors, or no scoped decision to test), 0 = clean. */
export const replayExitCode = (s) => (s.misses > 0 ? 2 : s.errors > 0 || s.scoped === 0 ? 1 : 0);

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const a = process.argv.slice(2);
  const val = (k, d) => (a.includes(k) ? a[a.indexOf(k) + 1] : d);
  const { summary } = replay({ n: Number(val("--n", "100")), turbo: val("--turbo", "npx turbo") });
  process.exit(replayExitCode(summary));
}
