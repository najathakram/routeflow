// new-clones.mjs (reuse-first Guard 2, W-1741): warn when a PR adds code that duplicates existing code.
//
//   node scripts/ci/new-clones.mjs [--base <ref>]      (default origin/master)
//
// Runs jscpd (devDependency, 5.4.3) once over the tree at HEAD with type-2 (renamed identifier) detection on, and
// computes "new in this PR" itself: a clone is new when at least half the lines of one side were ADDED by the PR
// (git diff -U0 against the merge base). jscpd's own `--baseline-from-ref` was tried first and rejected: it
// fingerprints by clone content, so a clone of code that is already cloned on the base can come back as old
// (seen on 5.4.3), and it scans a second tree (2 min here against 2 s for one scan). A reported side must be a
// TS/TSX file that is not ignored (migrations, specs, tests, e2e, code-map, generated).
// Output: `::error file=,line=::` annotations plus a job-summary table ($GITHUB_STEP_SUMMARY). BLOCKING (owner
// 2026-12-06, "Yes, make it block"): a new clone with no valid waiver exits 1. Waiver: a `Reuse-Waiver: <reason>`
// trailer (reason of at least 15 characters) on any commit in the PR range, or a `Reuse-Waiver:` line in the PR body.
// Every honoured waiver is appended to the audit log (<git dir>/skip-verify.log, or RF_AUDIT_LOG), but on a CI runner that file is thrown away: the lasting record is the `Reuse-Waiver:` line in the PR body. When jscpd or git
// itself fails the check fails OPEN (exit 0, a `::warning title=new-clones did not run::`): a broken tool is not a clone.
// If only the git waiver lookup fails, a valid PR-body waiver is still honoured; with none it stays BLOCKED (fails closed).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scrubbedGitEnv } from "../lib/check-git-hooks.mjs";
import { auditLogFor } from "../lib/verify-seats.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// JSCPD_JS points the job at a jscpd installed outside the workspace (new-clones job: --prefix $RUNNER_TEMP/jscpd).
export const JSCPD_JS =
  process.env.JSCPD_JS || path.resolve(HERE, "..", "..", "node_modules", "jscpd", "run-jscpd.js");

export const MAX_ANNOTATIONS = 30;
export const MAX_SUMMARY_ROWS = 200;

const SOURCE_RE = /\.(ts|tsx)$/;
// Ignored paths: prisma migrations, specs and tests, e2e, the code map, generated and build output.
const IGNORE_RES = [
  /(^|\/)prisma\/migrations\//,
  /\.(spec|test)\.(ts|tsx)$/,
  /(^|\/)__tests__\//,
  /(^|\/)e2e\//,
  /^\.claude\//,
  /(^|\/)\.claude\/code-map\//,
  /(^|\/)(generated|dist|build|\.next|node_modules|coverage)\//,
  /\.generated\.(ts|tsx)$/,
  /\.d\.ts$/,
  /(^|\/)(test|testing)\//,
  /-spec\.(ts|tsx)$/,
  /\.fixtures?\.(ts|tsx)$/,
  /-mock\.(ts|tsx)$/,
  /-fixtures\.(ts|tsx)$/,
  /^apps\/web\/test-utils\//,
  /^apps\/web\/lib\/test-support\//,
];

// Globs handed to jscpd (-i) so ignored files never enter the scan; isIgnored() re-checks the report.
export const JSCPD_IGNORE = [
  "**/node_modules/**",
  "**/prisma/migrations/**",
  "**/*.spec.ts",
  "**/*.spec.tsx",
  "**/*.test.ts",
  "**/*.test.tsx",
  "**/__tests__/**",
  "**/e2e/**",
  "**/.claude/**",
  "**/generated/**",
  "**/dist/**",
  "**/build/**",
  "**/.next/**",
  "**/coverage/**",
  "**/*.generated.ts",
  "**/*.d.ts",
  "**/test/**",
  "**/testing/**",
  "**/*-spec.ts",
  "**/*-spec.tsx",
  "**/*.fixture.ts",
  "**/*.fixture.tsx",
  "**/*.fixtures.ts",
  "**/*.fixtures.tsx",
  "**/*-mock.ts",
  "**/*-mock.tsx",
  "**/*-fixtures.ts",
  "**/*-fixtures.tsx",
  "apps/web/test-utils/**",
  "apps/web/lib/test-support/**",
  "local-assets/**",
  "docs/**",
  "mockups/**",
].join(",");

export const norm = (p) => String(p).replace(/\\/g, "/").replace(/^\.\//, "");
export const isIgnored = (p) => IGNORE_RES.some((re) => re.test(norm(p)));
export const isScannable = (p) => SOURCE_RE.test(norm(p)) && !isIgnored(p);

/**
 * The clones of a jscpd JSON report that are new in this PR: `isNew` and one side in a changed file.
 * Returns one entry per changed side: { file, line, endLine, otherFile, otherLine, tokens, kind }.
 */
export function newCloneWarnings(report, added) {
  const seen = new Set();
  const out = [];
  for (const d of report?.duplicates ?? []) {
    const sides = [
      [d.firstFile, d.secondFile],
      [d.secondFile, d.firstFile],
    ];
    for (const [mine, other] of sides) {
      const file = norm(mine?.name ?? "");
      const lines = added.get(file);
      if (!lines || !isScannable(file)) continue;
      const otherFile = norm(other?.name ?? "");
      if (isIgnored(otherFile)) continue;
      let hit = 0;
      for (let l = mine.start; l <= mine.end; l++) if (lines.has(l)) hit++;
      if (hit * 2 < mine.end - mine.start + 1) continue; // mostly old lines: a clone that was already there
      const key = `${file}:${mine.start}:${otherFile}:${other.start}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        file,
        line: mine.start,
        endLine: mine.end,
        otherFile,
        otherLine: other.start,
        tokens: d.tokens ?? 0,
        kind: d.kind ?? "exact",
      });
    }
  }
  return out.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

const esc = (s) => String(s).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");

export const WAIVER_MIN_CHARS = 15;
export const WAIVER_HELP =
  "To waive: add a `Reuse-Waiver: <why this copy is right, 15+ characters>` trailer to a commit in this PR, " +
  "or a `Reuse-Waiver:` line to the PR body (the PR body line is the lasting record; the runner log is thrown away), then re-run the job.";

export function annotation(w) {
  const msg =
    `${w.kind} clone (${w.tokens} tokens) of ${w.otherFile}:${w.otherLine}. ` +
    `Reuse or extend the existing code. ${WAIVER_HELP}`;
  return `::error file=${esc(w.file)},line=${w.line},endLine=${w.endLine},title=Reinvention blocked::${esc(msg)}`;
}

/** Valid `Reuse-Waiver:` reasons in a commit-message or PR-body text (one per line; 15+ characters after trim). */
export function parseWaivers(text) {
  const valid = [];
  const rejected = [];
  for (const m of String(text ?? "").matchAll(/^[ \t>*-]*Reuse-Waiver:[ \t]*(.*)$/gim)) {
    const reason = m[1].trim();
    (reason.length >= WAIVER_MIN_CHARS ? valid : rejected).push(reason);
  }
  return { valid, rejected };
}

/** Waivers from the commits in merge-base..HEAD plus an optional PR body. */
export function collectWaivers({ cwd, base, prBody = "" }) {
  const mb = git(cwd, ["merge-base", base, "HEAD"]);
  const msgs = git(cwd, ["log", "--format=%B%x00", `${mb}..HEAD`]);
  const a = parseWaivers(msgs);
  const b = parseWaivers(prBody);
  return { valid: [...a.valid, ...b.valid], rejected: [...a.rejected, ...b.rejected] };
}

/**
 * Append one audit line per honoured waiver, in the skip-verify.log shape
 * (`<iso> | <branch> | <head> | docs-only=no | <reason>`, see scripts/skip-verify-audit.mjs).
 * The path comes from auditLogFor (scripts/lib/verify-seats.mjs); RF_AUDIT_LOG or `logPath` override it.
 * Returns the log path, or "" when it could not be written.
 */
export function logWaiver({ cwd, reasons, clones, logPath }) {
  try {
    const file = logPath || process.env.RF_AUDIT_LOG || auditLogFor(cwd);
    if (!file) return "";
    const head = git(cwd, ["rev-parse", "--short", "HEAD"]);
    let branch = "?";
    try {
      branch = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]) || "?";
    } catch {
      /* keep ? */
    }
    const stamp = new Date().toISOString();
    const lines = reasons.map(
      (r) =>
        `${stamp} | ${branch} | ${head} | docs-only=no | reuse-waiver (${clones} new clone${clones === 1 ? "" : "s"}): ${r.replace(/\s+/g, " ")}`,
    );
    fs.appendFileSync(file, lines.join("\n") + "\n");
    return file;
  } catch {
    return "";
  }
}

export function summaryMarkdown(warnings) {
  const lines = ["### Reuse check: new clones in this PR (blocking unless waived)", ""];
  if (warnings.length === 0) {
    lines.push("No new clones of existing code.");
    return lines.join("\n") + "\n";
  }
  if (warnings.length > MAX_ANNOTATIONS)
    lines.push(
      `Only the first ${MAX_ANNOTATIONS} clones are annotated on the files; all ${warnings.length} are listed below.`,
      "",
    );
  lines.push(
    `${warnings.length} new clone${warnings.length === 1 ? "" : "s"}. A clone is a copy of existing code, even with renamed names. ${WAIVER_HELP}`,
    "",
    "| Where | Lines | Copy of | Kind | Tokens |",
    "| --- | --- | --- | --- | --- |",
  );
  for (const w of warnings.slice(0, MAX_SUMMARY_ROWS)) {
    lines.push(
      `| \`${w.file}\` | ${w.line}-${w.endLine} | \`${w.otherFile}:${w.otherLine}\` | ${w.kind} | ${w.tokens} |`,
    );
  }
  if (warnings.length > MAX_SUMMARY_ROWS)
    lines.push(``, `...and ${warnings.length - MAX_SUMMARY_ROWS} more.`);
  return lines.join("\n") + "\n";
}

function git(cwd, args) {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: scrubbedGitEnv(),
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error || r.status !== 0)
    throw new Error(`git ${args.join(" ")}: ${r.error?.message ?? r.stderr}`);
  return r.stdout.trim();
}

/** Parse `git diff -U0` output into Map<file, Set<added line number>> for scannable files. */
export function parseAddedLines(diff) {
  const map = new Map();
  let cur = null;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      const f = norm(line.slice(4).replace(/^b\//, "").trim());
      cur =
        f === "/dev/null" || !isScannable(f) ? null : (map.get(f) ?? map.set(f, new Set()).get(f));
      continue;
    }
    const m = cur && /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m) {
      const start = Number(m[1]);
      const n = m[2] === undefined ? 1 : Number(m[2]);
      for (let l = start; l < start + n; l++) cur.add(l);
    }
  }
  return map;
}

/** Lines this PR added to TS/TSX source files, vs the merge base with `base`. */
export function addedLinesByFile(cwd, base) {
  const mb = git(cwd, ["merge-base", base, "HEAD"]);
  return parseAddedLines(
    git(cwd, ["diff", "-U0", "--no-color", "--diff-filter=AMR", "-M", `${mb}..HEAD`]),
  );
}

/** Run jscpd once over the tree at HEAD; returns the parsed JSON report. */
export function runJscpd(cwd, jscpdJs = JSCPD_JS) {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "new-clones-"));
  try {
    const args = [
      jscpdJs,
      ".",
      "--format",
      "typescript,tsx",
      "--ignore-identifiers",
      "-i",
      JSCPD_IGNORE,
      "-r",
      "json",
      "-o",
      outDir,
      "--no-tips",
      "--no-colors",
      "-s",
    ];
    const r = spawnSync(process.execPath, args, {
      cwd,
      encoding: "utf8",
      env: scrubbedGitEnv(),
      maxBuffer: 64 * 1024 * 1024,
    });
    if (r.error) throw r.error;
    const file = path.join(outDir, "jscpd-report.json");
    if (!fs.existsSync(file))
      throw new Error(
        `jscpd wrote no report (exit ${r.status}): ${(r.stderr || r.stdout || "").slice(0, 300)}`,
      );
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

/** The whole check. Never throws; returns { warnings, note }. */
export function check({
  cwd = process.cwd(),
  base = "origin/master",
  jscpdJs,
  log = console.log,
} = {}) {
  try {
    const added = addedLinesByFile(cwd, base);
    if (added.size === 0) return { warnings: [], note: "no TS/TSX source files changed" };
    const report = runJscpd(cwd, jscpdJs);
    const warnings = newCloneWarnings(report, added);
    for (const w of warnings.slice(0, MAX_ANNOTATIONS)) log(annotation(w));
    if (warnings.length > MAX_ANNOTATIONS)
      log(`::notice::${warnings.length - MAX_ANNOTATIONS} more new clones in the job summary`);
    return { warnings, note: "" };
  } catch (e) {
    log(`::warning title=new-clones did not run::${esc(String(e?.message ?? e).slice(0, 400))}`);
    return { warnings: [], note: `skipped: ${e?.message ?? e}` };
  }
}

/** The PR body: from the API when the job has a token (a re-run sees a body edited after the event), else PR_BODY. */
function prBodyText() {
  const { GH_TOKEN, GITHUB_REPOSITORY, PR_NUMBER } = process.env;
  if (GH_TOKEN && GITHUB_REPOSITORY && PR_NUMBER) {
    const r = spawnSync(
      "gh",
      ["api", `repos/${GITHUB_REPOSITORY}/pulls/${PR_NUMBER}`, "--jq", ".body"],
      {
        encoding: "utf8",
      },
    );
    if (!r.error && r.status === 0) return r.stdout;
  }
  return process.env.PR_BODY ?? "";
}

/**
 * Decide the exit code: 0 clean, 0 with a valid waiver (logged), 1 for a clone with no valid waiver.
 * Returns { code, markdown }.
 */
export function decide({ warnings, note, cwd, base, prBody, logPath, log = console.log }) {
  if (warnings.length === 0)
    return {
      code: 0,
      markdown: note ? `### Reuse check\n\n${note}\n` : summaryMarkdown(warnings),
    };
  let waivers = { valid: [], rejected: [] };
  try {
    waivers = collectWaivers({ cwd, base, prBody });
  } catch (e) {
    // The git lookup failed: the commit trailers cannot be read. A valid PR-body waiver is still honoured; with none
    // the check stays BLOCKED (fails closed), because a clone was found and no waiver could be proven.
    waivers = parseWaivers(prBody);
    log(
      `::warning title=new-clones waiver lookup failed::git could not be read, so only the PR body is searched for a Reuse-Waiver (no valid one blocks): ${esc(String(e?.message ?? e).slice(0, 300))}`,
    );
  }
  if (waivers.valid.length > 0) {
    const file = logWaiver({ cwd, reasons: waivers.valid, clones: warnings.length, logPath });
    log(
      `::notice title=Reuse-Waiver honoured::${warnings.length} new clone(s) waived: ${esc(waivers.valid.join(" | "))}` +
        (file ? ` (logged to ${esc(file)})` : ""),
    );
    return {
      code: 0,
      markdown:
        summaryMarkdown(warnings) +
        `\nWAIVED by Reuse-Waiver: ${waivers.valid.map((r) => `"${r}"`).join("; ")}\n`,
    };
  }
  for (const w of warnings.slice(0, MAX_ANNOTATIONS)) log(annotation(w));
  if (warnings.length > MAX_ANNOTATIONS)
    log(`::notice::${warnings.length - MAX_ANNOTATIONS} more new clones in the job summary`);
  if (waivers.rejected.length > 0)
    log(
      `::error title=Reuse-Waiver too short::a waiver needs a reason of at least ${WAIVER_MIN_CHARS} characters; got ${waivers.rejected.map((r) => JSON.stringify(r)).join(", ")}`,
    );
  return { code: 1, markdown: summaryMarkdown(warnings) };
}

function main(argv) {
  const i = argv.indexOf("--base");
  const base = i >= 0 ? argv[i + 1] : "origin/master";
  const cwd = process.cwd();
  const { warnings, note } = check({ cwd, base, log: () => {} });
  // check() logs ::warning annotations itself; re-run quietly above so decide() owns the output. A tool failure
  // (note starts with "skipped") still prints its own did-not-run warning and exits 0.
  if (note.startsWith("skipped")) {
    console.log(`::warning title=new-clones did not run::${esc(note.slice(0, 400))}`);
    return finish(`### Reuse check\n\n${note}\n`, 0);
  }
  const { code, markdown } = decide({ warnings, note, cwd, base, prBody: prBodyText() });
  finish(markdown, code);
}

function finish(md, code) {
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
    } catch {
      /* the summary is a courtesy */
    }
  } else {
    console.log(md);
  }
  process.exit(code);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main(process.argv.slice(2));
