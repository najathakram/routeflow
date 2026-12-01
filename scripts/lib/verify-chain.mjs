// The middle of the `npm run verify` chain as data (infra-l1, 2026-11-29). Pure functions: parse the chain
// file, decide which steps this diff needs, run them through an injected `spawn`, print a timing table.
// The CLI is scripts/verify-chain.mjs; the proof is scripts/lib/verify-chain.test.mjs (`node --test`).
//
// Why a file: the chain used to be 65 `&&` steps on ONE line of package.json, so every lane that added
// a step conflicted with every other. One step per line merges cleanly. package.json keeps only the
// fixed bookends that app specs pin by string (freshness pre-step first; verify-turbo, the full
// campaign-check and the gate commit last), with `node scripts/verify-chain.mjs` between them.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isLedgerPath } from "./verify-scope.mjs";

export const COLUMN_SEP = " | ";
export const RUNNER_CMD = "node scripts/verify-chain.mjs";
/** Tag for a step whose script scans the whole tracked tree: any file anywhere can fail it, so it is never gated. */
export const TREE_TAG = "tree";

/** Parse the chain text. Throws on a malformed line or a duplicate id (a typo must not drop a step silently). */
export function parseChain(text) {
  const steps = [];
  const seen = new Set();
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const parts = line.split(COLUMN_SEP);
    if (parts.length < 4)
      throw new Error(`verify-chain line ${i + 1}: want "id | tags | paths | command": ${line}`);
    const [id, tagText, pathText, ...rest] = parts.map((p) => p.trim());
    const cmd = rest.join(COLUMN_SEP).trim();
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id))
      throw new Error(`verify-chain line ${i + 1}: bad id "${id}"`);
    if (!cmd) throw new Error(`verify-chain line ${i + 1}: empty command for ${id}`);
    if (seen.has(id)) throw new Error(`verify-chain line ${i + 1}: duplicate id ${id}`);
    seen.add(id);
    const env = {};
    const tags = new Set();
    for (const t of tagText
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean)) {
      const m = /^env:([A-Z0-9_]+)=(.*)$/.exec(t);
      if (m) env[m[1]] = m[2];
      else tags.add(t);
    }
    const paths = [
      ...new Set(
        pathText
          .split(";")
          .map((p) => p.trim())
          .filter(Boolean),
      ),
    ];
    if (tags.has(TREE_TAG) && paths.length)
      throw new Error(
        `verify-chain line ${i + 1}: ${id} is tagged "${TREE_TAG}" (scans the whole tree), so it takes no paths`,
      );
    steps.push({ id, tags, env, paths, cmd });
  });
  return steps;
}

/** The chain as one `&&` string, the shape the old package.json line had. */
export const chainAsText = (steps) => steps.map((s) => s.cmd).join(" && ");

// Docs-only: under docs/, local-assets/, .claude/code-map|lessons|handoffs/, or a ROOT-level *.md. A .md anywhere
// else (a skill's SKILL.md, a hook's notes) can be read by a tool, so it is code for this purpose.
const DOCS_RE = [
  /^docs\//,
  /^local-assets\//,
  /^\.claude\/(code-map|lessons|handoffs)\//,
  /^[^/]+\.md$/i,
];
// Ledger-only: isLedgerPath (scripts/lib/verify-scope.mjs, the one classifier allowed to name the register path).
const matchesAny = (res, f) => res.some((re) => re.test(f));

/**
 * "docs" | "ledger" | "docs+ledger" | "code" | "unknown". Light classes skip every tool self-test.
 * `null` (diff not computable) is "unknown" and runs everything.
 */
export function classifyChange(files) {
  if (!Array.isArray(files)) return "unknown";
  if (files.length === 0) return "code"; // nothing differs: do not guess, run the normal plan
  let docs = false;
  let ledger = false;
  for (const f of files) {
    if (matchesAny(DOCS_RE, f)) docs = true;
    else if (isLedgerPath(f)) ledger = true;
    else return "code";
  }
  return docs && ledger ? "docs+ledger" : docs ? "docs" : "ledger";
}

export const isLight = (cls) => cls === "docs" || cls === "ledger" || cls === "docs+ledger";

/** CI, FULL_VERIFY=1 or RF_VERIFY_ALL=1: every step runs. */
export const runsAll = (env = {}) =>
  Boolean(env.CI) || env.FULL_VERIFY === "1" || env.RF_VERIFY_ALL === "1";

const pathHit = (paths, files) =>
  files.some((f) => paths.some((p) => (p.endsWith("/") ? f.startsWith(p) : f === p)));

/**
 * Decide every step: { step, run, why }. `files` = changed paths against the merge-base (null = unknown).
 * A `tree` step (scans the whole tracked tree) has no paths and is never skipped as a docs/ledger-only change.
 * CI, FULL_VERIFY=1 and RF_VERIFY_ALL=1 run everything, except `local-only` steps under CI/FULL_VERIFY
 * (they would repeat a check that runs later in full).
 */
export function selectSteps(steps, { files, env = {} }) {
  const full = Boolean(env.CI) || env.FULL_VERIFY === "1";
  const all = runsAll(env);
  const cls = all ? "all" : classifyChange(files);
  const light = isLight(cls);
  return steps.map((step) => {
    const has = (t) => step.tags.has(t);
    if (has("local-only") && full)
      return { step, run: false, why: "local-only (CI/full runs the full check later)" };
    if (all || cls === "unknown")
      return { step, run: true, why: all ? "run all" : "diff unknown: run all" };
    if (light && has("selftest") && !has(TREE_TAG))
      return { step, run: false, why: `${cls}-only change` };
    if (has("selftest") && step.paths.length > 0 && !pathHit(step.paths, files))
      return { step, run: false, why: "diff touches none of its paths" };
    return { step, run: true, why: "" };
  });
}

const fmt = (ms) =>
  ms >= 60_000
    ? `${Math.floor(ms / 60_000)}m${String(Math.round((ms % 60_000) / 1000)).padStart(2, "0")}s`
    : `${(ms / 1000).toFixed(1)}s`;

/** The timing table: rows in run order, total, then the five slowest steps. */
export function formatTable(results) {
  const rows = results.map((r) => [
    r.id,
    r.skipped ? "-" : fmt(r.ms),
    r.skipped ? `skipped: ${r.why}` : r.code ? `FAILED exit ${r.code}` : "",
  ]);
  const w = Math.max(5, ...rows.map((r) => r[0].length));
  const ran = results.filter((r) => !r.skipped);
  const total = ran.reduce((a, r) => a + r.ms, 0);
  const out = [`verify chain timing (${ran.length} run, ${results.length - ran.length} skipped)`];
  for (const [id, t, n] of rows) out.push(`  ${id.padEnd(w)}  ${t.padStart(7)}  ${n}`.trimEnd());
  out.push(`  ${"TOTAL".padEnd(w)}  ${fmt(total).padStart(7)}`);
  const slow = [...ran].sort((a, b) => b.ms - a.ms).slice(0, 5);
  if (slow.length) out.push(`  slowest: ${slow.map((r) => `${r.id} ${fmt(r.ms)}`).join(", ")}`);
  out.push(
    "  (not in this table: the package.json bookends around this runner; verify-turbo prints its own total and heavy-slot wait/held)",
  );
  return out.join("\n");
}

/**
 * CI runs every step and lists ALL failures (R2-B, owner box 2026-11-30): one CI round shows every red step, not
 * just the first (#4614 took 3 rounds). A local run (the pre-push hook) still stops at the first failure: it is
 * the fast loop, and FULL_VERIFY=1 alone does not change that.
 */
export const keepGoingFor = (env = {}) => Boolean(env.CI);

/**
 * Run the selected steps in order. Default: stop at the first failure (exactly the old `&&` behaviour).
 * `keepGoing` (CI): run every step, then print one last line naming every failed step. `spawn(step)` returns
 * the exit status (null/undefined = killed = failure). Exit code = the FIRST failed step's code (0 = all passed).
 * Returns { code, results, failed: [ids] }; prints through `log`.
 */
export function runChain(
  selection,
  { spawn, now = Date.now, log = console.log, keepGoing = false },
) {
  const results = [];
  let code = 0;
  for (const { step, run, why } of selection) {
    if (!run) {
      results.push({ id: step.id, skipped: true, why, ms: 0 });
      continue;
    }
    log(`\n> verify-chain: ${step.id}  (${step.cmd})`);
    const t0 = now();
    const status = spawn(step);
    const ms = now() - t0;
    const r = {
      id: step.id,
      skipped: false,
      ms,
      code: status === 0 ? 0 : Number.isInteger(status) ? status : 1,
    };
    results.push(r);
    if (r.code === 0) continue;
    if (code === 0) code = r.code;
    if (keepGoing) {
      log(`\nverify-chain: step "${step.id}" failed (exit ${r.code}); CI keeps going.`);
      continue;
    }
    log(`\nverify-chain: step "${step.id}" failed (exit ${r.code}); later steps not run.`);
    break;
  }
  log("\n" + formatTable(results));
  const bad = results.filter((r) => !r.skipped && r.code !== 0);
  if (keepGoing && bad.length) {
    const ran = results.filter((r) => !r.skipped).length;
    log(
      `verify-chain: ${bad.length} of ${ran} steps FAILED: ` +
        bad.map((r) => `${r.id} (exit ${r.code})`).join(", "),
    );
  }
  return { code, results, failed: bad.map((r) => r.id) };
}

/**
 * What a pin should search: the package.json `verify` script with `node scripts/verify-chain.mjs` replaced by
 * the chain file's commands (when `root` has the chain file), i.e. the full `&&` chain in run order.
 * Fixture roots with a plain `&&` verify script come back unchanged.
 */
export function effectiveVerify(root, verifyScript = "") {
  const file = join(root, "scripts", "verify-chain.txt");
  if (!verifyScript.includes(RUNNER_CMD) || !existsSync(file)) return verifyScript;
  return verifyScript.replace(RUNNER_CMD, chainAsText(parseChain(readFileSync(file, "utf8"))));
}

/** effectiveVerify for a repo root (path or file URL), reading its package.json. */
export function readEffectiveVerify(rootOrUrl) {
  const root = rootOrUrl instanceof URL ? fileURLToPath(rootOrUrl) : rootOrUrl;
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  return effectiveVerify(root, typeof pkg.scripts?.verify === "string" ? pkg.scripts.verify : "");
}

// ---- path gates follow imports (infra-l1 M2) ----------------------------------------------------------------

const IMPORT_RES = [
  /\b(?:import|export)\b[^"'`;]*?\bfrom\s*["'](\.{1,2}\/[^"']+)["']/g,
  /\bimport\s*\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g,
  /\bimport\s*["'](\.{1,2}\/[^"']+)["']/g,
  /\brequire\s*\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g,
];

/** Pure. Relative import / export-from / dynamic import / require specifiers in a module's text. */
export function relativeSpecifiers(text) {
  const out = new Set();
  for (const re of IMPORT_RES) for (const m of String(text).matchAll(re)) out.add(m[1]);
  return [...out];
}

/**
 * The script file a step's command runs (`node [--import <preload>] [--test] <file>`), repo-relative; null when
 * there is none. The preload is the read tracer (scripts/lib/read-trace.mjs), which the scripts/lib/ floor covers.
 */
export function stepScript(cmd) {
  const m = /^node\s+(?:--import\s+\S+\s+)?(?:--test\s+)?([^\s"']+\.(?:mjs|cjs|js))(?:\s|$)/.exec(
    cmd.trim(),
  );
  return m ? m[1] : null;
}

const posix = (p) => p.split("\\").join("/");
const dirOf = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
function joinRel(dir, spec) {
  const parts = dir ? dir.split("/") : [];
  for (const seg of spec.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (!parts.length) return null; // escapes the repo
      parts.pop();
    } else parts.push(seg);
  }
  return parts.join("/");
}

/**
 * Repo-relative files `file` reaches through relative static imports (itself included), cycle-safe, depth-capped.
 * `fs` = { read(relPath) -> text (throws when missing), exists(relPath) -> bool }. Returns null when `file` itself
 * cannot be read (the caller then runs the step always); an import that resolves to no file is skipped.
 */
export function importClosure(file, fs, maxDepth = 8) {
  const root = posix(file);
  const seen = new Set();
  let frontier = [root];
  for (let depth = 0; frontier.length && depth <= maxDepth; depth++) {
    const next = [];
    for (const f of frontier) {
      if (seen.has(f)) continue;
      let text;
      try {
        text = fs.read(f);
      } catch {
        if (f === root) return null;
        continue;
      }
      seen.add(f);
      for (const spec of relativeSpecifiers(text)) {
        const base = joinRel(dirOf(f), spec);
        if (base === null) continue;
        const hit = [base, `${base}.mjs`, `${base}.js`, `${base}.cjs`, `${base}/index.mjs`].find(
          (c) => fs.exists(c),
        );
        if (hit && !seen.has(hit)) next.push(hit);
      }
    }
    frontier = next;
  }
  if (frontier.some((f) => !seen.has(f)))
    throw new Error(
      `importClosure(${root}): import depth passes ${maxDepth}; the closure would be incomplete`,
    );
  return [...seen];
}

/**
 * Widen every path-gated self-test: `scripts/lib/` as a floor plus every file its script reaches by import and,
 * when `fs.isFile` is given, every file that closure READS (`readClosure`, C2: a scope must cover its inputs, not
 * only its source). A gated step whose script cannot be named or read loses its gate (always runs).
 */
export function widenPaths(steps, fs) {
  return steps.map((s) => {
    if (!s.tags.has("selftest") || s.paths.length === 0) return s;
    const script = stepScript(s.cmd);
    // A closure that cannot be computed in full (unreadable script, a cap hit) is not a safe scope: run always.
    let closure = null;
    let reads = [];
    try {
      closure = script ? importClosure(script, fs) : null;
      if (closure && fs.isFile) reads = readClosure(script, fs);
    } catch {
      closure = null;
    }
    if (!closure) return { ...s, paths: [] };
    return { ...s, paths: [...new Set([...s.paths, "scripts/lib/", ...closure, ...reads])] };
  });
}

// ── Read coverage (C2) ────────────────────────────────────────────────────────────────────────────────────
// A path scope is safe only when it names every file the step READS, not only its own source (#4635: a guard read
// scripts/verify-chain.txt outside its paths and master went red). Static and over-inclusive on purpose: the
// caller keeps only names that are real files.
const ROOT_JOIN = /join\(\s*ROOT\s*((?:,\s*["'][^"'\n]+["']\s*)+)\)/g;
const QUOTED = /["'`]([A-Za-z0-9_.@-][A-Za-z0-9_.@/-]*)["'`]/g;
const DATA_EXT = /\.(?:mjs|cjs|js|ts|tsx|json|jsonl|txt|ya?ml|toml|md|sh)$/;
// A walk, readdir or glob over `join(ROOT, ...)` depends on every file below that directory (MED-1).
const DIR_READ =
  /\b(?:readdirSync|readdir|opendirSync|opendir|globSync|glob|walk\w*|list\w*Files?)\(\s*join\(\s*ROOT\s*((?:,\s*["'][^"'\n]+["']\s*)+)\)/g;

/**
 * Pure. Repo-relative names a module's text points at as data: `join(ROOT, "a", "b")` and quoted repo paths, plus
 * "a/b/" (a directory) for a readdir/glob/walk over `join(ROOT, "a", "b")`.
 */
export function readTargets(text) {
  const out = new Set();
  for (const m of String(text).matchAll(ROOT_JOIN))
    out.add([...m[1].matchAll(/["']([^"']+)["']/g)].map((p) => p[1]).join("/"));
  for (const m of String(text).matchAll(DIR_READ))
    out.add(`${[...m[1].matchAll(/["']([^"']+)["']/g)].map((p) => p[1]).join("/")}/`);
  for (const m of String(text).matchAll(QUOTED)) {
    const s = m[1].replace(/^\.\//, "");
    // A quoted "dir/" is a prefix, not a read: only a readdir/glob/walk call (DIR_READ) widens to a directory.
    if (s.endsWith("/")) continue;
    if (s.includes("/") || DATA_EXT.test(s)) out.add(s);
  }
  return [...out];
}

/**
 * Every repo file a step script reaches: its import closure, every real file those modules name as data, and the
 * same again for each script it names (a spawned tool), to a fixed point. `fs.isFile(rel)` decides "real file".
 */
export function readClosure(file, fs, maxScripts = 200) {
  const files = new Set();
  const queue = [file];
  const done = new Set();
  while (queue.length) {
    if (done.size >= maxScripts)
      throw new Error(
        `readClosure(${file}): more than ${maxScripts} scripts; the closure would be incomplete`,
      );
    const script = queue.shift();
    if (done.has(script)) continue;
    done.add(script);
    for (const f of importClosure(script, fs) ?? []) {
      files.add(f);
      let text = "";
      try {
        text = fs.read(f);
      } catch {
        continue;
      }
      for (const name of readTargets(text)) {
        if (name.endsWith("/")) {
          const d = [name.slice(0, -1), joinRel(dirOf(f), name.slice(0, -1))].find(
            (c) => c && fs.isDir?.(c),
          );
          if (d) files.add(`${d}/`);
          continue;
        }
        // A name is repo-relative (`join(ROOT, ...)`) or relative to the module naming it (`resolve(here, "x.mjs")`).
        const t = [name, joinRel(dirOf(f), name)].find((c) => c !== null && fs.isFile(c));
        if (!t || files.has(t)) continue;
        files.add(t);
        if (/\.(?:mjs|cjs|js)$/.test(t) && !done.has(t)) queue.push(t);
      }
    }
  }
  return [...files].sort();
}

/** True when a path list covers `file` (a `dir/` entry covers everything under it, a `dir/` read needs one at/above). */
export const pathsCover = (paths, file) =>
  paths.some((p) => (p.endsWith("/") ? file.startsWith(p) : file === p));

/** Files a path-scoped step reads that its (widened) paths do not cover: [] means the scope is safe. */
export function uncoveredReads(step, fs) {
  const script = stepScript(step.cmd);
  if (!script || step.paths.length === 0) return [];
  return readClosure(script, fs).filter((f) => !pathsCover(step.paths, f));
}
