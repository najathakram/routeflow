// pr-form.mjs: the `pr-form` check (infra-l2, 2026-11-29).
//
// Rules mirror .claude/hooks/stop.mjs, which this file must not drift from:
//   Gate 2 / Gate 3: a PR that changes code (apps|packages|scripts, non-test, no code-map change in the
//     same diff) or is a fix/* branch without a lessons change, needs the head commit trailer
//     `Bookkeeping-Follow-Up: pending`.
//   Gate 6: a code PR's body carries a `## Design Gate` heading.
//   Size: warn above 400 changed lines (lockfiles and generated files excluded).
// gh and the environment are injected so the self-test needs neither the network nor a token.

import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const TRAILER_RE = /^Bookkeeping-Follow-Up:\s*pending/im;
export const DESIGN_GATE_RE = /^#{1,3}\s+.*\bDesign Gate\b/im;
export const SIZE_WARN_LINES = 400;

const SKIP = /(node_modules|\.next|\/dist\/|\/build\/|\/coverage\/|\.turbo)/;
const TEST_FILE = /(\.(spec|test)\.[tj]sx?$|(^|\/)__tests__\/)/;
const GENERATED = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/;

export const isCodeFile = (f) =>
  /^(apps|packages|scripts)\/.*\.(ts|tsx|js|jsx|cjs|mjs|prisma)$/.test(f) &&
  !SKIP.test(f) &&
  !TEST_FILE.test(f);

export function evaluatePrForm({ files, headMessage, body, headRef, actor }) {
  const errors = [];
  const warnings = [];
  if (/^dependabot\[bot\]$/.test(actor || "")) return { errors, warnings, skipped: "dependabot" };
  const names = files.map((f) => f.filename);
  const codeChanged = names.some(isCodeFile);
  const mapChanged = names.some((f) => f.startsWith(".claude/code-map/"));
  const lessonsChanged = names.some((f) => f.startsWith(".claude/lessons/"));
  const isFix = /^fix\//.test(headRef || "");
  const hasTrailer = TRAILER_RE.test(headMessage || "");

  const needsTrailer = (codeChanged && !mapChanged) || (isFix && !lessonsChanged);
  if (needsTrailer && !hasTrailer) {
    errors.push(
      "head commit lacks the trailer `Bookkeeping-Follow-Up: pending` (code-map/lessons are updated in the docs-only follow-up PR; same rule as stop.mjs Gate 2 and Gate 3).",
    );
  }
  if (codeChanged && !DESIGN_GATE_RE.test(body || "")) {
    errors.push("PR body has no `## Design Gate` section (required for code PRs).");
  }
  const lines = files
    .filter((f) => !GENERATED.test(f.filename))
    .reduce((n, f) => n + (f.additions || 0) + (f.deletions || 0), 0);
  if (lines > SIZE_WARN_LINES) {
    warnings.push(
      `${lines} changed lines (warning above ${SIZE_WARN_LINES}): consider splitting the PR.`,
    );
  }
  return { errors, warnings };
}

const defaultGh = (args) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 1 << 28 });

export function run({ env = process.env, gh = defaultGh, log = console } = {}) {
  const repo = env.GITHUB_REPOSITORY;
  const n = env.PR_NUMBER;
  if (!repo || !n) {
    log.error("pr-form: GITHUB_REPOSITORY and PR_NUMBER are required");
    return 2;
  }
  const pr = JSON.parse(gh(["api", `repos/${repo}/pulls/${n}`]));
  const files = JSON.parse(
    gh(["api", "--paginate", "--slurp", `repos/${repo}/pulls/${n}/files?per_page=100`]),
  ).flat();
  const commits = JSON.parse(
    gh(["api", "--paginate", "--slurp", `repos/${repo}/pulls/${n}/commits?per_page=100`]),
  ).flat();
  const head = commits[commits.length - 1];
  const { errors, warnings, skipped } = evaluatePrForm({
    files,
    headMessage: head?.commit?.message ?? "",
    body: pr.body ?? "",
    headRef: pr.head?.ref ?? "",
    actor: pr.user?.login ?? "",
  });
  if (skipped) log.log(`pr-form: skipped (${skipped})`);
  for (const w of warnings) log.log(`::warning title=pr-form::${w}`);
  for (const e of errors) log.error(`::error title=pr-form::${e}`);
  if (!errors.length && !skipped) log.log("pr-form: ok");
  return errors.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.exit(run());
}
