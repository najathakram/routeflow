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

export const COLUMN_SEP = " | ";
export const RUNNER_CMD = "node scripts/verify-chain.mjs";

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
    steps.push({ id, tags, env, paths, cmd });
  });
  return steps;
}

/** The chain as one `&&` string, the shape the old package.json line had. */
export const chainAsText = (steps) => steps.map((s) => s.cmd).join(" && ");

const DOCS_RE = [
  /^docs\//,
  /\.md$/i,
  /^local-assets\//,
  /^\.claude\/(code-map|lessons|handoffs)\//,
];
const LEDGER_RE = [/^\.claude\/campaign\//];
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
    else if (matchesAny(LEDGER_RE, f)) ledger = true;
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
    if (light && has("selftest")) return { step, run: false, why: `${cls}-only change` };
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
  return out.join("\n");
}

/**
 * Run the selected steps in order, stop at the first failure (exactly the old `&&` behaviour). `spawn(step)`
 * returns the exit status (null/undefined = killed = failure). Returns { code, results }; prints through `log`.
 */
export function runChain(selection, { spawn, now = Date.now, log = console.log }) {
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
    if (r.code !== 0) {
      code = r.code;
      log(`\nverify-chain: step "${step.id}" failed (exit ${r.code}); later steps not run.`);
      break;
    }
  }
  log("\n" + formatTable(results));
  return { code, results };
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
