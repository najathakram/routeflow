#!/usr/bin/env node
// Replay (infra-l1 item 8; the push check was switched to Turbo's filter by R2-B on 2026-11-30, see --switched): over the last N merged PRs on origin/master, compare the affected
// scope scripts/lib/verify-scope.mjs computes with Turbo's own affected filter (`--filter=...[C~1...C]`) and print
// every case where ours would have left out a package whose tests Turbo says the change reaches. The owner
// decides from this output whether verify-scope's hand-kept graph can be replaced by Turbo's filter.
//
//   node scripts/verify-affected-replay.mjs [--n 100] [--turbo <turbo entry>] [--verbose]
//   node scripts/verify-affected-replay.mjs --switched [--n 100]   the switched-on push scope per merged commit
//     (verify-scope's scopeFromAffected over `turbo ls --affected` between C~1 and C) next to the old hand-kept graph
//
// Turbo is spawned WITHOUT a shell (R-422): under cmd.exe the `^` in `C^...C` is an escape character and was
// stripped, so Turbo compared a commit with itself, selected nothing, and every scoped row "passed". The parent
// is now written `C~1` and the argv goes straight to node + node_modules/turbo/bin/turbo. A row where Turbo
// selects no test package although the diff touches apps/* or packages/* is an ERROR row, never a pass.
//
// Approximation, stated in the output: both sides read TODAY's workspace graph and turbo.json, not the graph at
// each commit. Read-only: git log / git diff / turbo --dry=json, nothing written.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  computeScope,
  loadWorkspaces,
  scopeFromAffected,
  turboAffected,
} from "./lib/verify-scope.mjs";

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

/** Pure. True when a changed path lies inside a workspace (apps/<name>/... or packages/<name>/...). */
export const touchesWorkspace = (files) => files.some((f) => /^(apps|packages)\/[^/]+\//.test(f));

/** Pure. Turbo's argv for one merged commit: no `^` (a shell would eat it), the parent written as `~1`. */
export const turboArgs = (sha) => ["run", "test", "--dry=json", `--filter=...[${sha}~1...${sha}]`];

/**
 * Pure. How to start Turbo with no shell: { cmd, args }. Default: node + <root>/node_modules/turbo/bin/turbo
 * (the node_modules/.bin shims are shell scripts and .cmd files, which need a shell). `--turbo <file>`: a .exe
 * runs directly, anything else runs under node.
 */
export function turboCommand(root, override, nodePath = process.execPath) {
  const entry = override || join(root, "node_modules", "turbo", "bin", "turbo");
  return /\.exe$/i.test(entry) ? { cmd: entry, args: [] } : { cmd: nodePath, args: [entry] };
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

// No `shell` option: argv reaches the child exactly as written (R-422).
function sh(cmd, args) {
  const r = spawnSync(cmd, args, {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return r.status === 0 ? r.stdout : null;
}

export function replay({
  n = 100,
  turbo = turboCommand(ROOT),
  run = sh,
  log = console.log,
  verbose = false,
  root = ROOT,
} = {}) {
  const shas = (
    run("git", ["log", "--first-parent", "--format=%H", "-n", String(n), "origin/master"]) ?? ""
  )
    .split("\n")
    .filter(Boolean);
  const workspaces = loadWorkspaces(root);
  const rows = [];
  const fail = (sha, error, extra = {}) => {
    rows.push({ sha, error, ...extra });
    log(`ERROR ${sha.slice(0, 10)}  ${error}`);
  };
  for (const sha of shas) {
    const diff = run("git", ["diff", "--name-only", "--no-renames", `${sha}~1`, sha]);
    if (diff === null) {
      fail(sha, "git diff failed");
      continue;
    }
    const files = diff.split("\n").filter(Boolean);
    const ours = computeScope(files, workspaces);
    const out = run(turbo.cmd, [...turbo.args, ...turboArgs(sha)]);
    let dry = null;
    try {
      dry = out === null ? null : JSON.parse(out.slice(out.indexOf("{")));
    } catch {
      dry = null;
    }
    if (!dry) {
      fail(sha, "turbo dry-run failed");
      continue;
    }
    const turboPkgs = turboTestPackages(dry);
    if (turboPkgs.length === 0 && touchesWorkspace(files)) {
      // The R-422 failure mode: Turbo selected nothing for a change inside a workspace. Never a pass.
      fail(sha, "turbo selected no test package for a workspace diff", { mode: ours.mode });
      continue;
    }
    const misses = scopeMisses(ours, turboPkgs);
    rows.push({ sha, mode: ours.mode, misses, ours: ours.workspaces ?? [], turbo: turboPkgs });
    if (verbose)
      log(
        `ROW  ${sha.slice(0, 10)}  ${ours.mode}  ours=${(ours.workspaces ?? []).join(",") || "-"}  ` +
          `turbo=${turboPkgs.join(",") || "(none)"}`,
      );
    if (misses.length)
      log(
        `MISS ${sha.slice(0, 10)}  ours=${(ours.workspaces ?? []).join(",")}  missed=${misses.join(",")}`,
      );
  }
  const s = summarize(rows);
  log(
    `replay: ${s.checked} merged PRs checked (${s.full} full, ${s.scoped} scoped), ${s.misses} with a miss, ` +
      `${s.errors} in error. Both sides use today's workspace graph and turbo.json.`,
  );
  // Only scoped decisions can miss anything: this is the real sample size.
  log(`scoped sample: ${s.scoped}`);
  return { rows, summary: s };
}

/** Pure. "root-config" | "packages" | "app:<dir>" | "apps" | "other" for one commit's changed files. */
export function changeKind(files, fullScope) {
  if (fullScope) return "root-config";
  const ws = [...new Set(files.map((f) => /^(apps|packages)\/[^/]+/.exec(f)?.[0]).filter(Boolean))];
  if (ws.some((w) => w.startsWith("packages/"))) return "packages";
  if (ws.length === 1) return `app:${ws[0]}`;
  return ws.length ? "apps" : "other";
}

/**
 * The push scope as switched on, replayed: per merged commit, `scopeFromAffected` over Turbo's `ls --affected`
 * between C~1 and C, next to the old hand-kept graph. `affected(sha)` and `diff(sha)` are seams.
 */
export function switchedReplay({ shas, workspaces, diff, affected, log = console.log }) {
  const rows = [];
  for (const sha of shas) {
    const files = diff(sha);
    if (!files) {
      rows.push({ sha, error: "git diff failed" });
      continue;
    }
    const old = computeScope(files, workspaces);
    const now = scopeFromAffected(files, workspaces, affected(sha));
    const kind = changeKind(files, now.mode === "full");
    const row = {
      sha,
      kind,
      mode: now.mode,
      source: now.source ?? "",
      old: old.workspaces ?? ["ALL"],
      now: now.workspaces ?? ["ALL"],
    };
    rows.push(row);
    const what = now.mode === "full" ? `FULL (${now.reason})` : row.now.join(",");
    const note =
      now.source && !now.source.startsWith("turbo --affected") ? `  [${now.source}]` : "";
    const was = row.now.join() !== row.old.join() ? `  (old: ${row.old.join(",")})` : "";
    log(`SWITCH ${sha.slice(0, 10)}  ${kind.padEnd(20)} ${what}${note}${was}`);
  }
  const ok = rows.filter((r) => !r.error);
  const s = {
    checked: ok.length,
    errors: rows.length - ok.length,
    full: ok.filter((r) => r.mode === "full").length,
    turbo: ok.filter((r) => r.source.startsWith("turbo --affected")).length,
    fellBack: ok.filter((r) => r.mode === "scoped" && !r.source.startsWith("turbo --affected"))
      .length,
    turboAdded: ok.filter((r) => r.source.includes("turbo added")).length,
  };
  log(
    `switched replay: ${s.checked} commits (${s.full} full, ${s.turbo} scoped by turbo, ${s.fellBack} fell back to ` +
      `the walk alone, ${s.turboAdded} where turbo added a workspace the walk missed), ${s.errors} in error.`,
  );
  return { rows, summary: s };
}

/** Pure. 2 = a miss, 1 = the replay proves nothing (any error row, or no scoped decision to test), 0 = clean. */
export const replayExitCode = (s) => (s.misses > 0 ? 2 : s.errors > 0 || s.scoped === 0 ? 1 : 0);

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const a = process.argv.slice(2);
  const val = (k, d) => (a.includes(k) ? a[a.indexOf(k) + 1] : d);
  if (a.includes("--switched")) {
    const shas = (
      sh("git", [
        "log",
        "--first-parent",
        "--format=%H",
        "-n",
        val("--n", "100"),
        "origin/master",
      ]) ?? ""
    )
      .split("\n")
      .filter(Boolean);
    const { summary } = switchedReplay({
      shas,
      workspaces: loadWorkspaces(ROOT),
      diff: (sha) =>
        sh("git", ["diff", "--name-only", "--no-renames", `${sha}~1`, sha])
          ?.split("\n")
          .filter(Boolean) ?? null,
      affected: (sha) => turboAffected(ROOT, { base: `${sha}~1`, head: sha }),
    });
    process.exit(summary.errors || summary.checked === 0 ? 1 : 0);
  }
  const { summary } = replay({
    n: Number(val("--n", "100")),
    turbo: turboCommand(ROOT, val("--turbo", "")),
    verbose: a.includes("--verbose"),
  });
  process.exit(replayExitCode(summary));
}
