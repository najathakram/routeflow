#!/usr/bin/env node
// code-map-job.mjs: the fleet job that keeps the mechanical code map current (2026-12-01).
// usage: code-map-job.mjs [--branch docs/code-map-auto (prefix)] [--min-gap-min 60] [--live-dir <dir>] [--no-push] [--dry-run]
//   --no-push: rewrite the live copy only (a manual refresh never pushes)
//
// Every 5 min, when origin/master moved (runner-refresh fetches it), regenerate the map from origin/master's
// OWN objects (scripts/code-map-gen.mjs --rev, ~8 s, no LLM) and:
//   1. ALWAYS rewrite the machine-local LIVE copy (~/.routeflow/code-map-live/: the generated/** files plus
//      LIVE.json {sha, at, stats}), so lanes read a map that is at most one run behind master (orient
//      points at it);
//   2. at most once per --min-gap-min (hourly), when the map changed, open or update ONE docs-only PR
//      "docs(code-map): auto-refresh to <sha>" (generated/** + the _meta.json stamp) for the merge desk.
// No checkout, no branch switch, no force: the commit is built with a throwaway index (read-tree master,
// add the generated blobs, write-tree) as ONE commit whose only parent is origin/master, pushed to a FRESH
// branch <prefix>-<master10> (a new name for every master, so no old bot history ever rides along: a
// merge-chained branch dragged an old commit into the secrets-scan range of #4765). The job opens a new PR
// for it and closes the previous open bot PR(s) "superseded by #N". Old bot branches are left on origin
// (nothing is deleted or forced); a janitor pass can prune them later. The push runs the normal pre-push
// hooks of this checkout (leak guard, push guard, size ratchet); verify is skipped through the audited
// docs-only hatch.
// Every generated text and the PR body pass scripts/leak-check.mjs --text-file before anything leaves.
// A failure writes ~/.routeflow/fleet/code-map-alert.txt (ops-health shows it) and exits 1; success clears it.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildAll, GEN_DIR, MAP_DIR, stampMeta } from "../code-map-gen.mjs";
import { HERE, fleetDir, loadConfig, writeAtomic } from "./lib.mjs";

const REPO_ROOT = path.resolve(HERE, "..", "..");
export const DEFAULT_BRANCH = "docs/code-map-auto";
export const DEFAULT_MIN_GAP_MIN = 60;
export const DEFAULT_LIVE_DIR = path.join(os.homedir(), ".routeflow", "code-map-live");
export const stateFile = (dir = fleetDir()) => path.join(dir, "code-map-state.json");
export const alertFile = (dir = fleetDir()) => path.join(dir, "code-map-alert.txt");
export const prTitle = (sha) => `docs(code-map): auto-refresh to ${sha.slice(0, 10)}`;

const readJson = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return null;
  }
};

/**
 * The pure verdict: {local, push, line}. local = rewrite the live copy (master moved since it was written);
 * push = refresh the PR (master moved since the last push or no-op verdict, and the gap has passed).
 */
export function decide({ master, state = {}, now, minGapMin = DEFAULT_MIN_GAP_MIN }) {
  if (!master) return { local: false, push: false, line: "origin/master unreadable" };
  const where = `master ${master.slice(0, 10)}${state.pr ? `, PR #${state.pr}` : ""}`;
  const local = state.lastMaster !== master;
  const gap = state.lastPushAt ? (now - Date.parse(state.lastPushAt)) / 60_000 : Infinity;
  const pushPending = state.lastPushedMaster !== master;
  const push = pushPending && gap >= minGapMin;
  if (!local && !push)
    return {
      local,
      push,
      line: pushPending
        ? `${where}: live map current; PR batched (last push ${gap.toFixed(0)} min ago, gap ${minGapMin})`
        : `${where}: unchanged since last run`,
    };
  return { local, push, line: `${where}: regenerating` };
}

/** Rewrite the live copy in place: every generated file, stale ones removed, LIVE.json last. */
export function writeLive(liveDir, outputs, { sha, stats, now }) {
  // LIVE.json is the proof this job owns the dir: a non-empty dir without it (a typo'd --live-dir, a repo
  // path) is refused before anything is written or deleted, never wiped (R-687)
  let names = [];
  try {
    names = fs.readdirSync(liveDir);
  } catch {
    // no dir yet: created below
  }
  if (names.length && !names.includes("LIVE.json"))
    throw new Error(
      `${liveDir} is not a live code-map dir (non-empty, no LIVE.json); refusing to write`,
    );
  const prefix = `${GEN_DIR}/`;
  const keep = new Set();
  for (const [p, text] of outputs) {
    if (!p.startsWith(prefix)) continue;
    const rel = p.slice(prefix.length);
    keep.add(rel.split("/").join(path.sep));
    const dest = path.join(liveDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmpFile = `${dest}.tmp-${process.pid}`;
    fs.writeFileSync(tmpFile, text);
    fs.renameSync(tmpFile, dest);
  }
  const walk = (d, rel = "") => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? path.join(rel, e.name) : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), r);
      else if (r !== "LIVE.json" && !keep.has(r)) fs.rmSync(path.join(d, e.name), { force: true });
    }
  };
  walk(liveDir);
  writeAtomic(path.join(liveDir, "LIVE.json"), { sha, at: new Date(now).toISOString(), stats });
  return keep.size;
}

export function prBody(stats) {
  return [
    "Automatic refresh of the mechanical code map (`.claude/code-map/generated/**` and the `_meta.json` stamp),",
    `generated by \`scripts/code-map-gen.mjs --rev ${stats.sha.slice(0, 10)}\` in the fleet job \`code-map-refresh\`.`,
    "",
    `- ${stats.files} source files in ${stats.modules} modules (${stats.parts} parts)`,
    `- ${stats.needsProse} modules have no hand-written sentence yet: see \`generated/NEEDS-PROSE.md\``,
    "- Docs-only. Hand-written map files are untouched. Leak-checked before push.",
    "- Never merged by the job: the merge desk squash-merges it on its gate.",
    "",
    "Generated by the RouteFlow fleet scheduler.",
  ].join("\n");
}

/** Real side effects, injectable for tests. */
export function realDeps(cwd = REPO_ROOT) {
  const run = (cmd, args, opts = {}) =>
    execFileSync(cmd, args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 200_000,
      ...opts,
    });
  return {
    git: (args, opts = {}) => run("git", args, opts),
    gh: (args) => run("gh", args, { timeout: 60_000 }),
    node: (args, opts = {}) => run(process.execPath, args, opts),
    build: (rev) => buildAll({ rev, cwd }),
  };
}

/** Optional: format with the repo's own prettier when this checkout has it (the generator output is already stable). */
async function prettierFormat(outputs) {
  let prettier;
  try {
    prettier = await import("prettier");
  } catch {
    return outputs;
  }
  const out = new Map();
  for (const [p, t] of outputs) {
    const opts = (await prettier.resolveConfig(path.join(REPO_ROOT, p))) ?? {};
    out.set(p, await prettier.format(t, { ...opts, filepath: p }));
  }
  return out;
}

/** Build the commit with a throwaway index; returns {commit, tree, parents} or null when nothing changes. */
export function buildCommit({ deps, master, files, removed, prevHead, message, tmpDir }) {
  const env = { ...process.env, GIT_INDEX_FILE: path.join(tmpDir, "code-map-index") };
  const g = (args, opts = {}) => deps.git(args, { env, ...opts }).trim();
  g(["read-tree", master]);
  for (const [p, text] of files) {
    const blob = g(["hash-object", "-w", "--stdin"], { input: text });
    g(["update-index", "--add", "--cacheinfo", `100644,${blob},${p}`]);
  }
  for (const p of removed) g(["update-index", "--force-remove", "--", p]);
  const tree = g(["write-tree"]);
  if (tree === g(["rev-parse", `${master}^{tree}`])) return null; // master already has this map
  // the previous refresh already carries this generated map (master moved on, but not in a way the map
  // shows): no new branch or PR. prevHead is only compared, never a parent.
  const genOf = (rev) => {
    try {
      return g(["rev-parse", "--verify", "--quiet", `${rev}:${GEN_DIR}`]);
    } catch {
      return null;
    }
  };
  if (prevHead && genOf(tree) && genOf(tree) === genOf(prevHead)) return null;
  const parents = [master];
  const commit = g(["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-m", message]);
  return { commit, tree, parents };
}

export async function runJob({
  deps = realDeps(),
  dir = fleetDir(),
  branchPrefix = DEFAULT_BRANCH,
  minGapMin = DEFAULT_MIN_GAP_MIN,
  dryRun = false,
  now = Date.now(),
  repo = loadConfig().repo,
  format = prettierFormat,
  liveDir = DEFAULT_LIVE_DIR,
  noPush = false,
}) {
  const state = readJson(stateFile(dir)) ?? {};
  let master = null;
  try {
    master = deps.git(["rev-parse", "origin/master"]).trim();
  } catch {
    // reported by decide
  }
  const d = decide({ master, state, now, minGapMin });
  if (noPush && d.push) {
    d.push = false;
    if (!d.local) d.line = `master ${master.slice(0, 10)}: live map current (--no-push)`;
  }
  if (!d.local && !d.push) return { ok: !!master, line: d.line };
  const b = deps.build(master);
  const at = new Date(now).toISOString();
  let liveNote = "";
  if (d.local && !dryRun) {
    const n = writeLive(liveDir, b.outputs, { sha: master, stats: b.stats, now });
    liveNote = `; live map ${n} files`;
  }
  // a docs-only bookkeeping of "nothing to push for this master": stop re-checking it
  const settle = (extra = {}) =>
    writeAtomic(stateFile(dir), {
      ...state,
      lastMaster: master,
      lastRunAt: at,
      ...extra,
    });
  if (!d.push) {
    if (!dryRun) settle();
    return {
      ok: true,
      line: `master ${master.slice(0, 10)}${liveNote}; PR batched (gap ${minGapMin} min)`,
    };
  }
  if (!b.changed) {
    if (!dryRun) settle({ lastPushedMaster: master });
    return {
      ok: true,
      line: `master ${master.slice(0, 10)}${liveNote}; generated map already current`,
    };
  }
  const files = await format(
    new Map([
      ...b.outputs,
      [
        `${MAP_DIR}/_meta.json`,
        stampMeta(b.meta, { sha: master, stats: b.stats, now: new Date(now).toISOString() }),
      ],
    ]),
  );
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "code-map-job-"));
  try {
    // leak check: every generated text and the PR text, before anything is written to git or GitHub
    const title = prTitle(master);
    const body = prBody(b.stats);
    const scan = path.join(tmpDir, "scan.txt");
    fs.writeFileSync(scan, [title, body, ...files.values()].join("\n"));
    try {
      deps.node([path.join(REPO_ROOT, "scripts", "leak-check.mjs"), "--text-file", scan]);
    } catch (e) {
      throw new Error(
        `leak-check refused the generated map (exit ${e.status ?? "?"}); nothing pushed`,
      );
    }
    const branch = `${branchPrefix}-${master.slice(0, 10)}`;
    const built = buildCommit({
      deps,
      master,
      files,
      removed: b.stale,
      prevHead: state.head ?? null,
      message: `${title}\n\n${b.stats.files} files, ${b.stats.modules} modules; ${b.stats.needsProse} modules need prose.\nGenerated by scripts/code-map-gen.mjs (fleet job code-map-refresh).`,
      tmpDir,
    });
    const base = `master ${master.slice(0, 10)}: ${b.stats.files} files, ${b.stats.modules} modules, ${b.stats.needsProse} need prose${liveNote}`;
    if (!built) {
      if (!dryRun) settle({ lastPushedMaster: master });
      return { ok: true, line: `${base}; master already holds this map` };
    }
    if (dryRun)
      return {
        ok: true,
        line: `${base}; dry run: would push ${built.commit.slice(0, 10)} to ${branch}`,
      };
    // the fresh branch name is derived from master, so a branch already on origin is this same refresh
    // (an earlier run pushed, then the PR call failed): keep it, push nothing, never force
    const already = deps.git(["ls-remote", "origin", `refs/heads/${branch}`]).trim();
    const commit = already ? already.split(/\s+/)[0] : built.commit;
    if (!already)
      deps.git(["push", "origin", `${built.commit}:refs/heads/${branch}`], {
        env: {
          ...process.env,
          SKIP_VERIFY: "1",
          SKIP_VERIFY_REASON:
            "code-map auto-refresh: docs-only (.claude/code-map/**), built from origin/master",
        },
        timeout: 220_000,
      });
    const open = JSON.parse(
      deps.gh([
        "pr",
        "list",
        "--repo",
        repo,
        "--state",
        "open",
        "--limit",
        "200",
        "--json",
        "number,headRefName",
      ]) || "[]",
    );
    const isBot = (n) => n === branchPrefix || n.startsWith(`${branchPrefix}-`);
    let pr = open.find((p) => p.headRefName === branch)?.number ?? null;
    if (pr) deps.gh(["pr", "edit", String(pr), "--repo", repo, "--title", title, "--body", body]);
    else {
      const url = deps.gh([
        "pr",
        "create",
        "--repo",
        repo,
        "--base",
        "master",
        "--head",
        branch,
        "--title",
        title,
        "--body",
        body,
      ]);
      pr = Number((/\/pull\/(\d+)/.exec(url) || [])[1]) || null;
    }
    // the previous bot PR(s) (including the legacy <prefix> branch of #4765) are replaced by this one
    if (pr)
      for (const old of open.filter((p) => p.number !== pr && isBot(p.headRefName)))
        deps.gh([
          "pr",
          "close",
          String(old.number),
          "--repo",
          repo,
          "--comment",
          `superseded by #${pr}`,
        ]);
    writeAtomic(stateFile(dir), {
      lastMaster: master,
      lastPushedMaster: master,
      lastPushAt: at,
      lastRunAt: at,
      head: commit,
      branch,
      pr,
      stats: b.stats,
    });
    return {
      ok: true,
      line: `${base}; pushed ${commit.slice(0, 10)} to ${branch}, PR #${pr ?? "?"}`,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const flags = (argv) => {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--dry-run" || argv[i] === "--no-push") o[argv[i].slice(2)] = true;
    else if (argv[i].startsWith("--")) o[argv[i].slice(2)] = argv[++i];
  }
  return o;
};

export async function main(argv = process.argv.slice(2), { dir = fleetDir(), ...rest } = {}) {
  const o = flags(argv);
  let r;
  try {
    r = await runJob({
      dir,
      branchPrefix: o.branch || DEFAULT_BRANCH,
      minGapMin: Number(o["min-gap-min"] ?? DEFAULT_MIN_GAP_MIN),
      dryRun: !!o["dry-run"],
      noPush: !!o["no-push"],
      ...(o["live-dir"] ? { liveDir: o["live-dir"] } : {}),
      ...rest,
    });
  } catch (e) {
    const msg = String(e.stderr || e.message || e)
      .trim()
      .split("\n")
      .slice(-2)
      .join(" ")
      .slice(0, 300);
    r = { ok: false, line: `FAILED: ${msg}`, why: msg };
  }
  // every not-ok result alerts (a throw, or e.g. an unreadable origin/master); a run the scheduler kills
  // never gets here, and its redOnFail row in jobs.json turns ops-health red instead (R-687)
  if (!o["dry-run"]) {
    if (r.ok) fs.rmSync(alertFile(dir), { force: true });
    else {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        alertFile(dir),
        `${new Date().toISOString()} code-map refresh failed: ${r.why ?? r.line}\n`,
      );
    }
  }
  console.log(`code-map: ${r.line}`);
  return r.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
