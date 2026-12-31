// pr-form.mjs: the `pr-form` check (infra-l2, 2026-11-29).
//
// Rules mirror .claude/hooks/stop.mjs, which this file must not drift from:
//   Gate 2 / Gate 3: a PR that changes code (apps|packages|scripts, non-test, no hand-written code-map
//     change in the same diff; generated/** and _meta.json do not count) or is a fix/* branch without a lessons change, needs the head commit trailer
//     `Bookkeeping-Follow-Up: pending`. Always an error.
//   Gate 6: a code PR carries a Design Gate: a body heading whose text starts with "Design Gate", or
//     "Design Gate" / "Design-Gate:" in the head commit body. stop.mjs Gate 6 is still warn-only, so
//     this is a WARNING until DESIGN_GATE_MODE below flips to "error" (one const, one diff).
//     C4: a body gate is also run through the future-proof checker (check-gate.mjs, the check
//     reviewers run on the PR body); its problems are a finding at the same mode. A checker that
//     cannot run is always an error.
//     W-1955 (owner box "Required for money and screens", 2026-12-11): for a money or screen PR (isMoneyFile /
//     isScreenFile below) a missing or invalid Design Gate is an ERROR whatever DESIGN_GATE_MODE says; any other code PR
//     keeps the mode.
//   Graph line (W-1955): a code PR under apps/ or packages/ whose diff adds or removes an exported declaration needs
//     a `graph@<sha> radius` line (or `graph miss: <why>`) in the body: a WARNING until GRAPH_LINE_MODE flips.
//   Reverts (head subject `Revert "...` AND a `revert-*` head branch, as GitHub's Revert button makes)
//   pass with a notice; a `Revert "` subject on any other branch is checked as normal. Dependabot is skipped.
//   Beta rows (W-2526, evaluateBetaBody): an invalid beta-captures block, or a screen PR with none, is an ERROR.
//   Title (W-2038): every item id in the title (W-12, B1424, I-191) must be in the body: a WARNING until TITLE_ID_MODE flips.
//   Size: warn above 400 changed lines (lockfiles and generated files excluded).
// gh and the environment are injected so the self-test needs neither the network nor a token.

import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  TRAILER_RE,
  hasBookkeepingTrailer,
  isHandMapPath,
  lastOwnCommit,
} from "../lib/bookkeeping-trailer.mjs";
import { validateBody } from "../beta/validate-body.mjs";
import { touchesUi } from "../beta/queue.mjs";

// "warn" | "error": what a code PR without a Design Gate gets. Flip to "error" only with stop.mjs Gate 6.
export const DESIGN_GATE_MODE = "warn";
// "warn" | "error": what a PR that changes an exported symbol without a graph radius line gets.
// TODO(2026-12-12): flip to "error" (owner: warn for one day, then enforce).
export const GRAPH_LINE_MODE = "warn";

// "warn" | "error": what a PR whose title names an id its body lacks gets. A warning for a day first.
export const TITLE_ID_MODE = "warn";
const ITEM_ID_RE = /\b(?:W-\d+|I-\d+|B\d{2,})\b/g;

// The trailer rule (which commits, and a plain line match, never git's %(trailers) parser) lives in one place,
// shared with stop.mjs Gates 2/3: scripts/lib/bookkeeping-trailer.mjs.
export { TRAILER_RE };
export const DESIGN_GATE_RE = /^#{1,3}\s+Design Gate\b/im;
const COMMIT_GATE_RE = /\bDesign Gate\b|^Design-Gate:/im;
const REVERT_RE = /^Revert "/;
export const SIZE_WARN_LINES = 400;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const CHECK_GATE = path.join(repoRoot, ".claude/skills/future-proof/scripts/check-gate.mjs");

/** The problems check-gate.mjs reports for a PR body ([] = PASS). Throws if the checker cannot run. */
export function checkGateBody(body) {
  const r = spawnSync(process.execPath, [CHECK_GATE, "-"], { input: body, encoding: "utf8" });
  if (r.error) throw r.error;
  if (r.status === 0) return [];
  const problems = r.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^\[(missing|invalid)\]/.test(l));
  if (r.status !== 1 || !problems.length) {
    throw new Error(`exit ${r.status}: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
  }
  return problems;
}

const SKIP = /(node_modules|\.next|\/dist\/|\/build\/|\/coverage\/|\.turbo)/;
const TEST_FILE = /(\.(spec|test)\.[tj]sx?$|(^|\/)__tests__\/)/;
const GENERATED = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/;

// Money code: the pricing package and the api's finance modules. Screen code: web and mobile React files.
export const isMoneyFile = (f) =>
  /^packages\/pricing\//.test(f) ||
  /^apps\/api\/src\/(billing|invoices|credit-notes|estimates|vendor-bills|receivables|recurring-invoices|payment-requests|payment-review|stripe-connect|supplier-statements|bookkeeping|orders|returns|collections|gateways|promotions|sales-agents)\//.test(
    f,
  );
export const isScreenFile = (f) => /^apps\/(web|mobile)\/(app|components)\/.*\.tsx$/.test(f);

// An added or removed exported declaration in a file's patch (apps/ and packages/ only).
const EXPORT_LINE_RE =
  /^[+-]\s*export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|enum|interface|type|\{)/m;
export const GRAPH_LINE_RE = /graph@[0-9a-f]{7,40}\b|graph miss:/i;
export const changesExportedSymbol = (file) =>
  /^(apps|packages)\//.test(file.filename) &&
  isCodeFile(file.filename) &&
  EXPORT_LINE_RE.test(file.patch || "");

export const isCodeFile = (f) =>
  /^(apps|packages|scripts)\/.*\.(ts|tsx|js|jsx|cjs|mjs|prisma)$/.test(f) &&
  !SKIP.test(f) &&
  !TEST_FILE.test(f);

export function evaluatePrForm({
  files,
  headMessage,
  // #4727 / R-677: the newest non-merge commit among the branch's own commits (not on the base).
  lastCommitMessage = headMessage,
  body,
  headRef,
  actor,
  title = "",
  titleIdMode = TITLE_ID_MODE,
  designGateMode = DESIGN_GATE_MODE,
  graphLineMode = GRAPH_LINE_MODE,
  checkGate = checkGateBody,
}) {
  const errors = [];
  const warnings = [];
  if (/^dependabot\[bot\]$/.test(actor || "")) return { errors, warnings, skipped: "dependabot" };
  if (REVERT_RE.test(headMessage || "") && /^revert-/.test(headRef || ""))
    return { errors, warnings, skipped: "revert" };
  const unnamed = [...new Set(title.match(ITEM_ID_RE))].filter(
    (id) => !new RegExp(`\\b${id}\\b`).test(body || ""),
  );
  if (unnamed.length) {
    (titleIdMode === "error" ? errors : warnings).push(
      `the PR title names ${unnamed.join(", ")} but the body does not: say in the body what the PR does for each, or take it out of the title.`,
    );
  }
  const names = files.map((f) => f.filename);
  const codeChanged = names.some(isCodeFile);
  // the hand-written map only: generated/** and _meta.json are the fleet job's (bookkeeping-trailer.mjs)
  const mapChanged = names.some(isHandMapPath);
  const lessonsChanged = names.some((f) => f.startsWith(".claude/lessons/"));
  const isFix = /^fix\//.test(headRef || "");
  const hasTrailer = hasBookkeepingTrailer(headMessage, lastCommitMessage);

  const needsTrailer = (codeChanged && !mapChanged) || (isFix && !lessonsChanged);
  if (needsTrailer && !hasTrailer) {
    errors.push(
      "head commit lacks the trailer `Bookkeeping-Follow-Up: pending` (code-map/lessons are updated in the docs-only follow-up PR; same rule as stop.mjs Gate 2 and Gate 3).",
    );
  }
  const bodyOf = (m) => (m || "").split("\n").slice(1).join("\n");
  const commitBody = `${bodyOf(headMessage)}\n${bodyOf(lastCommitMessage)}`;
  const strictGate = names.some((n) => isCodeFile(n) && (isMoneyFile(n) || isScreenFile(n)));
  const gateFindings = designGateMode === "error" || strictGate ? errors : warnings;
  if (codeChanged && DESIGN_GATE_RE.test(body || "")) {
    try {
      const problems = checkGate(body);
      if (problems.length) {
        gateFindings.push(
          `the PR body's Design Gate fails check-gate.mjs: ${problems.join("; ")} (template: .claude/skills/future-proof/references/GATE-TEMPLATE.md).`,
        );
      }
    } catch (e) {
      errors.push(`could not run check-gate.mjs: ${e.message}`);
    }
  } else if (codeChanged && !COMMIT_GATE_RE.test(commitBody)) {
    gateFindings.push(
      "no Design Gate: add a `## Design Gate` heading to the PR body, or `Design Gate` / `Design-Gate:` to the head commit body.",
    );
  }
  if (files.some(changesExportedSymbol) && !GRAPH_LINE_RE.test(body || "")) {
    (graphLineMode === "error" ? errors : warnings).push(
      "the diff adds or removes an exported symbol under apps/ or packages/ and the body has no graph line: add `graph@<sha> radius <Sym...>: <output or 'none'>` (node scripts/graph.mjs radius <Sym...>) or `graph miss: <why>`.",
    );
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

// W-2526: capture rows are checked here with the runner's own validator. A present block that fails is always an
// error; a screen PR (the runner's touchesUi) with no block is an error too. Not mirrored in stop.mjs (no beta rule there).
export function evaluateBetaBody({ files, body, validate = validateBody }) {
  const r = validate(body ?? "");
  if (!r.ok)
    return [`the PR body's beta-captures block fails the runner's validator: ${r.message}`];
  if (r.none && touchesUi(files.map((f) => f.filename)))
    return [
      "a screen PR needs a ```beta-captures block in the body (see scripts/beta/README.md; check it with node scripts/beta/validate-body.mjs <body file>).",
    ];
  return [];
}

// Messages are escaped for workflow-command output.
const annotation = (level, message) =>
  `::${level} title=pr-form::${String(message).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")}`;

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
  // The head is the PR's own head sha, never "the last entry of the commits list" (that list is
  // capped at 250 and its order is not a contract).
  const headSha = pr.head?.sha;
  if (!headSha) {
    log.error(annotation("error", "the PR has no head sha"));
    return 2;
  }
  const head = JSON.parse(gh(["api", `repos/${repo}/commits/${headSha}`]));
  // #4727 / R-677: a merge head ("merge master") carries no trailer of its own. Read the newest non-merge commit among
  // the branch's OWN commits: the compare API lists the commits on the head that are not on the base (from their
  // merge-base), so master's squash commits, which carry the trailer too, are never read whatever the merge order.
  // No checkout history is needed (CI clones at depth 1). No base sha: the head's message alone.
  const baseSha = pr.base?.sha;
  const own = baseSha
    ? JSON.parse(
        gh([
          "api",
          "--paginate",
          "--slurp",
          `repos/${repo}/compare/${baseSha}...${headSha}?per_page=100`,
        ]),
      ).flatMap((page) => page?.commits ?? [])
    : [];
  const last = lastOwnCommit(own);
  const { errors, warnings, skipped } = evaluatePrForm({
    files,
    headMessage: head?.commit?.message ?? "",
    lastCommitMessage: last?.commit?.message ?? "",
    body: pr.body ?? "",
    headRef: pr.head?.ref ?? "",
    actor: pr.user?.login ?? "",
    title: pr.title ?? "",
  });
  if (!skipped) errors.push(...evaluateBetaBody({ files, body: pr.body ?? "" }));
  if (skipped) log.log(annotation("notice", `skipped (${skipped})`));
  for (const w of warnings) log.log(annotation("warning", w));
  for (const e of errors) log.error(annotation("error", e));
  if (!errors.length && !skipped) log.log("pr-form: ok");
  return errors.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.exit(run());
}
