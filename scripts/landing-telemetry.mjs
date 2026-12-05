#!/usr/bin/env node
// Landing telemetry (R1-b): one row per merged PR — route, review rounds, lines, rework-of and cost — so the factory
// scoreboard (metric 7) can say whether a routine helped. Read-only toward GitHub, git and the bug register; it writes
// only local-assets/telemetry/landings.jsonl in the MAIN checkout (append-only; readers merge rows per PR with
// latestByPr: gh facts from the newest row, cost from the newest costed row of each host).
// Spec: local-assets/handoff/2026-10-28/R1-landing-telemetry-SPEC.md.
// --since walks GraphQL merged PRs (scripts/lib/merged-prs.mjs), never GitHub search, whose index can answer 0.
//
// USAGE
//   node scripts/landing-telemetry.mjs --pr <n> [--json] [--dry-run]
//   node scripts/landing-telemetry.mjs --since <date> [--json] [--dry-run]
//     --pr        one merged PR (the ops-post-push merge confirmer runs this, detached)
//     --since     every PR merged since <date>: run by hand to back-fill merges the confirmer never saw
//     --json      print the rows
//     --dry-run   compute and print, write nothing
//     --fixture   <dir> read gh, board and transcript inputs from fixture files (self-test only)
// Exit 0 ok, 1 a source failed (named on stderr, nothing written), 2 usage.
//
// FIELDS AND THEIR BASIS (a basis says where the number came from; nothing is estimated)
//   route        HEAD/PR-body trailer `Factory-Route:` -> "trailer"; else inferred from the branch -> "inferred"; else "none"
//   reviewRounds distinct shas with a code-review verdict on the fleet board (verdictOf: first line names #<pr>
//                exactly, verdict PASS/FAIL/BLOCK after reviewer slot names are removed) -> "board"; none -> null
//   reworkOf     trailer `Rework-Of: #<n>` -> "trailer"; else the title citing #<n> beside fix/follow-up/revert/...,
//                or the body saying "revert/supersede/hotfix/follow-up to/rework of #<n>" -> "inferred"
//   costUsd      this host's transcript lines inside [first commit - 2 h, merge + 15 min]: lines on the PR branch ->
//                "branch", plus subagents whose description (else first prompt) names exactly this PR or branch and
//                no other PR -> "mention"; none -> null, never 0. A row says which host it saw.
//   members*     train rows only (route "train"); the review and cost live on the member PRs, so the train row keeps its
//                own reviewRounds/costUsd and adds the members' beside them, nothing double counted. Members are the
//                PRs whose mergeCommit is a --no-ff merge inside the train (`git rev-list --merges <oid>^1..<oid>`):
//                  members              sorted member PR numbers ([] when none); null on a non-train row
//                  membersBasis         "git"; "none" on a non-train row
//                  membersReviewRounds  sum of the members' non-null reviewRounds; null when none has one
//                  membersCostUsd       sum of the members' finite costUsd; null when none is costed, never 0 for unknown
//                  membersCosted        how many members were costed
//                  membersLines         sum of the members' lines
//                Every other member* field is null on a non-train row. `--pr <train>` also emits the member rows.
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ghMergedPrPages, listMergedPrsSince, pagesFromList } from "./lib/merged-prs.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");
const GH_REPO = "najathakram/routeflow";
const BOARD_ISSUE = Number(process.env.FLEET_BOARD_ISSUE || 3686);
export const LANDINGS_FILE = path.join("local-assets", "telemetry", "landings.jsonl");
export const ROUTES = [
  "dev-pipeline",
  "bug-pipeline",
  "bug-swarm",
  "lane",
  "light-loop",
  "train",
  "docs",
  "manual",
];
const PR_FIELDS =
  "number,title,headRefName,createdAt,mergedAt,mergeCommit,additions,deletions,changedFiles,body,commits";
const CMD_TIMEOUT_MS = 120_000;
const PAGE_SIZE = 50;
const RETRY_MS = 5000;
const HOUR_MS = 3_600_000;
// GraphQL node fields that yield the shapes landingRow, costWindow and trailerOf read (see fromGraphql). Commits are
// capped at the last 100: the HEAD commit (trailers) is always among them, and createdAt still bounds the cost window.
const GRAPHQL_FIELDS =
  "number title headRefName createdAt mergedAt additions deletions changedFiles body mergeCommit { oid } " +
  "commits(last: 100) { nodes { commit { oid authoredDate committedDate messageHeadline messageBody } } }";

class UsageError extends Error {}

// ── pure ─────────────────────────────────────────────────────────────────────────────────────

const trailer = (text, key) =>
  String(text ?? "").match(new RegExp(`^${key}:\\s*(.+?)\\s*$`, "im"))?.[1] ?? null;

/** Trailer text: the HEAD commit's message body, then the PR body. */
function trailerOf(pr, key) {
  const head = pr.commits?.[pr.commits.length - 1];
  return trailer(head?.messageBody, key) ?? trailer(pr.body, key);
}

export function routeOf(pr) {
  const t = trailerOf(pr, "Factory-Route")?.toLowerCase();
  if (t && ROUTES.includes(t)) return { route: t, routeBasis: "trailer" };
  const b = String(pr.headRefName ?? "").toLowerCase();
  const inferred = /^train\//.test(b)
    ? "train"
    : /swarm/.test(b)
      ? "bug-swarm"
      : /^bug\//.test(b)
        ? "bug-pipeline"
        : /(^|[/-])(w-?\d+|row-?\d+|sa-?\d+|b\d+)(\b|[-_])/.test(b)
          ? "lane"
          : /^docs\//.test(b)
            ? "docs"
            : null;
  return inferred
    ? { route: inferred, routeBasis: "inferred" }
    : { route: null, routeBasis: "none" };
}

const REWORK_WORD =
  /\b(fix(es|ed)?|follow-?ups?|fold(s|ed)?|revert(s|ed)?|supersed(e|es|ed)|hotfix|regress(ion)?)\b/i;

// A body names rework only in these explicit phrases; "Fixes #2554" (an issue) or "from the #3869 review" (a stacked
// feature) is not rework, and trailers such as `Bookkeeping-Follow-Up:` never match.
const BODY_REWORK_RE =
  /\b(?:revert(?:s|ed)?|supersed(?:e|es|ed)|hotfix(?:es)? for|follow-?up to|rework of)\s+#(\d{3,5})(?!\d)/i;

export function reworkOf(pr) {
  const t = trailerOf(pr, "Rework-Of")?.match(/#?(\d+)/)?.[1];
  if (t) return { reworkOf: Number(t), reworkBasis: "trailer" };
  const title = String(pr.title ?? "");
  for (const m of title.matchAll(/#(\d{3,5})(?!\d)/g)) {
    const n = Number(m[1]);
    const near = title.slice(Math.max(0, m.index - 40), m.index + m[0].length + 40);
    if (n !== pr.number && REWORK_WORD.test(near)) return { reworkOf: n, reworkBasis: "inferred" };
  }
  const b = String(pr.body ?? "").match(BODY_REWORK_RE);
  if (b && Number(b[1]) !== pr.number) return { reworkOf: Number(b[1]), reworkBasis: "inferred" };
  return { reworkOf: null, reworkBasis: "none" };
}

// Reviewer slot names ("PASS 1 of 2", "PASS 2 (re-run)", "PASS 1 (sole)") are not verdicts.
const SLOT_RE = /\bPASS\s+\d+(?:\s+of\s+\d+)?(?:\s*\((?:sole|delta|re-run)\))?/g;
// Upper-case verdict words; HOLD and NOT CLEAN are verdicts that did not pass.
const VERDICT_RE = /\b(PASS|FAIL|BLOCK(?:ED)?|HOLD|NOT CLEAN)\b/g;
const BOLD_VERDICT_RE = /\*\*\s*(PASS|FAIL|BLOCK(?:ED)?|HOLD)\b[^*]{0,20}\*\*/;
// Gate results and rulings posted on the board are not code-review verdicts.
const NOT_REVIEW_RE = /^(?:DB lane|Re-proof|SA-\d+)\b|\b(?:apple-ux|mm-ux|UX)\b|follow-up:/i;

/**
 * One board comment -> { pr, sha, pass } when its first line is a code-review verdict, else null. The PR is the first
 * `#<n>` (exact number); the sha follows `@` or `at` (a backtick between is fine); the verdict is the LAST upper-case
 * PASS / FAIL / BLOCK once slot names are removed, so "PASS 2 · #3770 @ sha · PASS WITH NOTES" is one PASS.
 */
export function verdictOf(body) {
  const first =
    String(body ?? "")
      .split(/\r?\n/)
      .find((l) => l.trim()) ?? "";
  // Markdown out; a `#` stays only where it starts a PR number.
  const head = first
    .replace(/[*`_]+/g, " ")
    .replace(/#+(?!\d)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (NOT_REVIEW_RE.test(head)) return null;
  const pr = first.match(/#(\d{3,5})(?!\d)/)?.[1];
  if (!pr) return null;
  const sha = head.match(/(?:@|\bat)\s*([0-9a-f]{7,40})(?![0-9a-z])/i)?.[1]?.toLowerCase() ?? null;
  const words = [...head.replace(SLOT_RE, " ").matchAll(VERDICT_RE)];
  let verdict = words.at(-1)?.[1] ?? null;
  // "## review-c verdict: #3762 at <sha> (tier 1, PASS 1)" puts the verdict in bold on one of the next lines.
  if (!verdict)
    for (const l of String(body ?? "")
      .split(/\r?\n/)
      .filter((x) => x.trim())
      .slice(1, 4)) {
      verdict = l.match(BOLD_VERDICT_RE)?.[1] ?? null;
      if (verdict) break;
    }
  if (!verdict) return null;
  return { pr: Number(pr), sha: sha?.slice(0, 7) ?? null, pass: verdict === "PASS" };
}

/** Board comments (chronological) -> verdicts for one PR: rounds = distinct shas, firstPass = the first round all PASS. */
export function reviewOf(prNumber, comments) {
  const verdicts = [];
  comments.forEach((c, i) => {
    const v = verdictOf(c.body);
    // A verdict with no sha is its own round (keyed by its comment).
    if (v && v.pr === prNumber)
      verdicts.push({ round: v.sha ?? `comment-${c.id ?? i}`, pass: v.pass });
  });
  if (!verdicts.length)
    return { reviewRounds: null, firstPass: null, verdicts: null, reviewBasis: "none" };
  const firstRound = verdicts[0].round;
  return {
    reviewRounds: new Set(verdicts.map((v) => v.round)).size,
    firstPass: verdicts.filter((v) => v.round === firstRound).every((v) => v.pass),
    verdicts: {
      pass: verdicts.filter((v) => v.pass).length,
      fail: verdicts.filter((v) => !v.pass).length,
    },
    reviewBasis: "board",
  };
}

export const typeOf = (title) =>
  String(title ?? "")
    .match(/^(\w+)(\(|!|:)/)?.[1]
    ?.toLowerCase() ?? null;

export function hostClass(name = os.hostname()) {
  const n = name.toLowerCase();
  return /mini/.test(n)
    ? "macmini"
    : /macbook|mbp/.test(n)
      ? "macbook"
      : /mac/.test(n)
        ? "mac"
        : "pc";
}

export function landingRow(pr, { comments, cost, host, nowIso }) {
  return {
    v: 1,
    pr: pr.number,
    mergedAt: pr.mergedAt ?? null,
    mergeSha: pr.mergeCommit?.oid ?? null,
    branch: pr.headRefName ?? null,
    title: pr.title ?? null,
    type: typeOf(pr.title),
    lines: (pr.additions ?? 0) + (pr.deletions ?? 0),
    files: pr.changedFiles ?? null,
    ...routeOf(pr),
    ...reviewOf(pr.number, comments),
    ...reworkOf(pr),
    costUsd: cost?.costUsd ?? null,
    costBasis: cost?.costUsd != null ? cost.basis : "none",
    // A train row gets these from membersFields once the member rows exist.
    members: null,
    membersBasis: "none",
    membersReviewRounds: null,
    membersCostUsd: null,
    membersCosted: null,
    membersLines: null,
    host,
    computedAt: nowIso,
  };
}

/** GraphQL node -> the gh `pr view` shape: commits { nodes { commit } } becomes the flat commit list. */
export function fromGraphql(node) {
  const { commits, ...rest } = node;
  return {
    ...rest,
    commits: Array.isArray(commits) ? commits : (commits?.nodes ?? []).map((n) => n.commit),
  };
}

/** The member PRs of a train: candidates whose merge commit is one of the merges inside it, never the train itself. */
export function trainMembers(train, merges, candidates) {
  const shas = new Set(merges.map((m) => m.sha));
  return candidates.filter(
    (c) => c.number !== train.number && c.mergeCommit?.oid != null && shas.has(c.mergeCommit.oid),
  );
}

/**
 * The PR numbers a train's own member merges name (`chore(train): merge #N ...`, the train convention), from the
 * merges inside it. Re-merges and "Merge master into PR" commits are never expected members.
 */
export function expectedTrainMembers(merges) {
  const nums = merges
    .map((m) => TRAIN_MERGE.exec(m.subject ?? "")?.[1])
    .filter(Boolean)
    .map(Number);
  return [...new Set(nums)].sort((a, b) => a - b);
}
const TRAIN_MERGE = /^chore\(train\): merge #(\d+)\b/;

/** The train row's members* fields from its member rows (see the header). */
export function membersFields(memberRows) {
  const sum = (xs) => (xs.length ? Math.round(xs.reduce((s, x) => s + x, 0) * 1e6) / 1e6 : null);
  const costs = memberRows.map((r) => r.costUsd).filter((c) => Number.isFinite(c));
  return {
    members: memberRows.map((r) => r.pr).sort((a, b) => a - b),
    membersBasis: "git",
    membersReviewRounds: sum(memberRows.map((r) => r.reviewRounds).filter(Number.isFinite)),
    membersCostUsd: sum(costs),
    membersCosted: costs.length,
    membersLines: memberRows.reduce((s, r) => s + (r.lines ?? 0), 0),
  };
}

/**
 * One merged row per PR. gh facts (route, rounds, lines...) come from the newest row; cost is summed over hosts, each
 * host's from its newest COSTED row, so a later re-run that found no transcripts (cleaned up, or another host) never
 * erases a cost already measured. `costHosts` names what each host contributed.
 */
export function latestByPr(rows) {
  const groups = new Map();
  for (const r of rows) {
    if (!groups.has(r.pr)) groups.set(r.pr, []);
    groups.get(r.pr).push(r);
  }
  return [...groups.values()].map((g) => {
    g.sort((a, b) => String(a.computedAt).localeCompare(String(b.computedAt)));
    const base = g.at(-1);
    const byHost = {};
    for (const r of g) if (r.costUsd != null) byHost[r.host ?? "unknown"] = r;
    const hosts = Object.keys(byHost).sort();
    if (!hosts.length) return { ...base, costHosts: null };
    const newestCosted = hosts
      .map((h) => byHost[h])
      .sort((a, b) => String(a.computedAt).localeCompare(String(b.computedAt)))
      .at(-1);
    const sum = hosts.reduce((s, h) => s + byHost[h].costUsd, 0);
    return {
      ...base,
      costUsd: Math.round(sum * 1e6) / 1e6,
      costBasis: newestCosted.costBasis,
      costHosts: Object.fromEntries(hosts.map((h) => [h, byHost[h].costUsd])),
    };
  });
}

const SLACK_BEFORE_MS = 2 * 3_600_000;
const SLACK_AFTER_MS = 15 * 60_000;

/** [lo, hi] for transcript lines that can belong to the PR: first commit (or creation) - 2 h .. merge + 15 min. */
export function costWindow(pr) {
  const starts = [
    pr.createdAt,
    ...(pr.commits ?? []).flatMap((c) => [c.authoredDate, c.committedDate]),
  ]
    .map((d) => Date.parse(d))
    .filter(Number.isFinite);
  const merged = Date.parse(pr.mergedAt);
  return {
    lo: starts.length ? Math.min(...starts) - SLACK_BEFORE_MS : 0,
    hi: Number.isFinite(merged) ? merged + SLACK_AFTER_MS : Infinity,
  };
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ── cost from this host's transcripts ────────────────────────────────────────────────────────

/** Sum session-usage's own accounting over the transcript lines that belong to the PR. */
export async function costFor(pr, { transcriptDir }) {
  // One folder or several: the main checkout's plus each worktree's (transcriptDirsFor).
  const dirs = [transcriptDir].flat().filter((d) => d && existsSync(d));
  // A literal specifier: scripts-live-target-guard.spec counts a computed import() as a possible DB client.
  const su = await import("../.claude/skills/model-routing/scripts/session-usage.mjs");
  if (!dirs.length) return null;
  const { table } = su.loadPriceTable({});
  const warnings = [];
  const records = [];
  const bases = new Set();
  const { lo, hi } = costWindow(pr);
  const inWindow = (o) => {
    const t = Date.parse(o.timestamp);
    return Number.isFinite(t) && t >= lo && t <= hi;
  };
  // Exact references only: #387 never matches "#3874", and fix/w785 never matches fix/w785-followups.
  const prRe = new RegExp(`#${pr.number}(?!\\d)`);
  const branchRe = pr.headRefName
    ? new RegExp(`(?<![\\w./-])${escapeRe(pr.headRefName)}(?![\\w./-])`)
    : null;
  const prsNamed = (s) => new Set([...s.matchAll(/#(\d{3,5})(?!\d)/g)].map((m) => m[1]));
  // A subagent is billed to this PR only when it names this PR (or branch) and no other PR: one that names two is
  // shared work, and billing it in full to both would make the rows add up to more than was spent.
  const namesOnlyThis = (s) =>
    (prRe.test(s) || (branchRe?.test(s) ?? false)) &&
    [...prsNamed(s)].every((n) => Number(n) === pr.number);
  const files = [];
  for (const dir of dirs)
    for (const f of readdirSync(dir)) {
      const full = path.join(dir, f);
      if (f.endsWith(".jsonl")) files.push({ full, sub: false });
      const subs = path.join(full, "subagents");
      if (existsSync(subs))
        for (const s of readdirSync(subs))
          if (s.endsWith(".jsonl")) files.push({ full: path.join(subs, s), sub: true });
    }
  for (const { full, sub } of files) {
    // Coarse pre-filter only: a file last written before the window opened holds no line inside it.
    if (statSync(full).mtimeMs < lo) continue;
    if (sub) {
      // The description says what the agent was for; the prompt may cite other PRs as examples, so it is read only
      // when there is no description.
      let desc = "";
      try {
        desc = String(
          JSON.parse(readFileSync(full.replace(/\.jsonl$/, ".meta.json"), "utf8")).description ??
            "",
        );
      } catch {
        /* no meta */
      }
      const text = desc.trim() ? desc : readFileSync(full, "utf8").slice(0, 4000);
      if (namesOnlyThis(text)) {
        const mine = [...su.readUsageRecords(full, warnings, inWindow)];
        if (mine.length) {
          records.push(...mine);
          bases.add("mention");
        }
        continue;
      }
    }
    const onBranch = [
      ...su.readUsageRecords(full, warnings, (o) => o.gitBranch === pr.headRefName && inWindow(o)),
    ];
    if (onBranch.length) {
      records.push(...onBranch);
      bases.add("branch");
    }
  }
  if (!records.length) return null;
  const agg = su.aggregate(records, table, 600_000, warnings);
  // Same rule as the agent-log hook: one unpriced model makes the cost null, never a partial sum.
  if (Object.values(agg.byModel).some((b) => b.costUsd == null))
    return { costUsd: null, basis: "unpriced" };
  return { costUsd: agg.total.costUsd, basis: bases.has("branch") ? "branch" : "mention" };
}

// ── IO ───────────────────────────────────────────────────────────────────────────────────────

function run(cmd, args, cwd = REPO_ROOT) {
  return execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    timeout: CMD_TIMEOUT_MS,
    shell: false,
    maxBuffer: 64 << 20,
  });
}

/**
 * The MAIN checkout, or null. Fail closed: the confirmer's detached child can outlive a worktree removed right after
 * the merge, and guessing a root there would re-create the deleted folder.
 */
function mainCheckoutRoot() {
  try {
    return path.dirname(
      run("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim(),
    );
  } catch {
    return null;
  }
}

/**
 * ~/.claude/projects/<encoded main checkout>, as session-usage encodes it, plus the folder of every worktree under
 * <root>/.claude/worktrees (encoded `<main>--claude-worktrees-<name>`): lanes run in worktrees, so a PR built in one
 * has its transcripts there, never in the main checkout's folder. A folder outlives its worktree, so it still counts.
 */
export function transcriptDirsFor(root, projects = path.join(os.homedir(), ".claude", "projects")) {
  if (!root) return [];
  const main = root.replace(/[^A-Za-z0-9]/g, "-");
  let names = [];
  try {
    names = readdirSync(projects);
  } catch {
    return [];
  }
  return names
    .filter((n) => n === main || n.startsWith(`${main}--claude-worktrees-`))
    .sort()
    .map((n) => path.join(projects, n));
}

/**
 * The merged PRs to write rows for, and each train's member PRs. `src` is the live (gh + git) or fixture source:
 * { viewPr(n), fetchPage, mergesOf(oid), retries?, wait?(ms) }. --since: every merged PR since the date (members are among them).
 * --pr: that PR; a train also pulls in its members, found among the PRs merged within an hour before it.
 * A source that fails throws, so a train never silently gets no members. GitHub marks members merged a few seconds
 * after the train, and the merge hook runs at once: a member its `chore(train): merge #N` commit names but the list
 * lacks is re-listed `src.retries` times, `src.wait(ms)` apart, then the run throws (no row; --since back-fills it).
 */
export function gatherPrs(opts, src) {
  const list = (floorMs) =>
    listMergedPrsSince(floorMs, src.fetchPage, { pageSize: PAGE_SIZE }).map(fromGraphql);
  const found = opts.pr ? [src.viewPr(opts.pr)] : list(Date.parse(opts.since));
  const prs = found.filter((p) => p.mergedAt);
  const membersOf = new Map();
  let candidates = opts.pr ? null : prs;
  for (const train of prs.filter((p) => routeOf(p).route === "train")) {
    const oid = train.mergeCommit?.oid;
    if (!oid) throw new Error(`train #${train.number} has no merge commit`);
    const merges = src.mergesOf(oid);
    const expected = expectedTrainMembers(merges);
    const floor = Date.parse(train.mergedAt) - HOUR_MS;
    candidates ??= list(floor);
    let members = trainMembers(train, merges, candidates);
    const missing = () => expected.filter((n) => !members.some((m) => m.number === n));
    for (let i = 0; missing().length && i < (src.retries ?? 0); i++) {
      src.wait?.(RETRY_MS);
      candidates = list(floor);
      members = trainMembers(train, merges, candidates);
    }
    if (missing().length) {
      throw new Error(
        `train #${train.number}: member merge(s) ${missing()
          .map((n) => `#${n}`)
          .join(", ")} not marked merged on GitHub yet; ` +
          "no row written (it would undercount). Re-run with --since to back-fill it.",
      );
    }
    membersOf.set(train.number, members);
  }
  const all = new Map(prs.map((p) => [p.number, p]));
  for (const members of membersOf.values()) for (const m of members) all.set(m.number, m);
  // The named PR first (--pr), then by number: a stable order whatever order the walk returned.
  const rank = (p) => (p.number === opts.pr ? 0 : 1);
  const ordered = [...all.values()].sort((a, b) => rank(a) - rank(b) || a.number - b.number);
  return { prs: ordered, membersOf };
}

/**
 * Merge commits inside a train as {sha, subject} (`git log --merges <oid>^1..<oid>`). The post-merge hook runs this
 * before anyone has fetched the train's merge commit (GitHub made it), so a missing commit is fetched by its oid alone,
 * with --no-write-fetch-head: the only side effect is that commit's objects, never FETCH_HEAD or a ref.
 */
export function liveMerges(oid, git = (args) => run("git", args)) {
  const have = () => {
    try {
      git(["cat-file", "-e", `${oid}^{commit}`]);
      return true;
    } catch {
      return false;
    }
  };
  if (!have()) {
    try {
      git(["fetch", "-q", "--no-write-fetch-head", "origin", oid]);
    } catch {
      // reported below
    }
    if (!have())
      throw new Error(
        `git: train merge commit ${oid} is not in this checkout and \`git fetch origin ${oid}\` did not bring it`,
      );
  }
  return parseMerges(git(["log", "--merges", "--format=%H %s", `${oid}^1..${oid}`]), oid);
}

/** "<sha> <subject>" lines (a bare sha is fine) -> [{sha, subject}], without the train's own merge. */
export function parseMerges(text, oid) {
  return String(text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const at = l.indexOf(" ");
      return at < 0 ? { sha: l, subject: "" } : { sha: l.slice(0, at), subject: l.slice(at + 1) };
    })
    .filter((m) => m.sha !== oid);
}

function liveInputs(opts) {
  const { prs, membersOf } = gatherPrs(opts, {
    viewPr: (n) =>
      JSON.parse(
        run("gh", ["pr", "view", String(n), "-R", GH_REPO, "--json", `${PR_FIELDS},state`]),
      ),
    fetchPage: ghMergedPrPages((args) => run("gh", args), GH_REPO, GRAPHQL_FIELDS),
    mergesOf: liveMerges,
    retries: 3,
    wait: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  });
  const oldest = prs.map((p) => p.createdAt).sort()[0];
  const comments = oldest
    ? JSON.parse(
        run("gh", [
          "api",
          "--paginate",
          "--slurp",
          `repos/${GH_REPO}/issues/${BOARD_ISSUE}/comments?per_page=100&since=${oldest}`,
        ]),
      ).flat()
    : [];
  return {
    prs,
    membersOf,
    comments,
    transcriptDir: transcriptDirsFor(mainCheckoutRoot()),
    nowIso: new Date().toISOString(),
  };
}

function fixtureInputs(dir, opts) {
  const read = (f) => JSON.parse(readFileSync(path.join(dir, f), "utf8"));
  const all = read("gh-prs.json");
  const { prs, membersOf } = gatherPrs(opts, {
    viewPr: (n) => {
      const pr = all.find((p) => p.number === n);
      if (!pr) throw new Error(`fixture has no PR #${n}`);
      return pr;
    },
    fetchPage: pagesFromList(all.filter((p) => p.mergedAt)),
    mergesOf: (oid) => {
      const file = path.join(dir, "rev-list", `${oid}.txt`);
      if (!existsSync(file)) throw new Error(`fixture has no rev-list/${oid}.txt`);
      return parseMerges(readFileSync(file, "utf8"), oid);
    },
  });
  return {
    prs,
    membersOf,
    comments: read("board-comments.json"),
    transcriptDir: path.join(dir, "transcripts"),
    nowIso: readFileSync(path.join(dir, "now.txt"), "utf8").trim(),
  };
}

const USAGE = `usage: node scripts/landing-telemetry.mjs (--pr <n> | --since <date>) [--json] [--dry-run] [--fixture <dir>]`;

export function parseArgs(argv) {
  const o = { json: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") o.json = true;
    else if (a === "--dry-run") o.dryRun = true;
    else if (a === "--pr" && /^\d+$/.test(argv[i + 1] ?? "")) o.pr = Number(argv[++i]);
    else if (a === "--since" && Number.isFinite(Date.parse(argv[i + 1] ?? ""))) o.since = argv[++i];
    else if (a === "--fixture" && argv[i + 1]) o.fixture = argv[++i];
    else throw new UsageError(USAGE);
  }
  if (!o.pr === !o.since) throw new UsageError(USAGE);
  return o;
}

export async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    console.error(e.message);
    return 2;
  }
  let inputs;
  try {
    inputs = opts.fixture ? fixtureInputs(opts.fixture, opts) : liveInputs(opts);
  } catch (e) {
    console.error(
      `landing-telemetry: a source failed, nothing written: ${e.message.split("\n")[0]}`,
    );
    return 1;
  }
  const host = opts.fixture ? "pc" : hostClass();
  const rows = [];
  try {
    for (const pr of inputs.prs) {
      const cost = await costFor(pr, { transcriptDir: inputs.transcriptDir });
      rows.push(landingRow(pr, { comments: inputs.comments, cost, host, nowIso: inputs.nowIso }));
    }
    // A train row adds its members' review and cost (computed above) beside its own.
    const rowOf = new Map(rows.map((r) => [r.pr, r]));
    for (const [train, members] of inputs.membersOf)
      Object.assign(rowOf.get(train), membersFields(members.map((m) => rowOf.get(m.number))));
  } catch (e) {
    console.error(
      `landing-telemetry: cost source (session-usage / transcripts) failed, nothing written: ${String(e?.message ?? e).split("\n")[0]}`,
    );
    return 1;
  }
  if (!opts.dryRun && !opts.fixture && rows.length) {
    const root = mainCheckoutRoot();
    if (!root) {
      console.error("landing-telemetry: git cannot resolve the main checkout, nothing written");
      return 1;
    }
    const file = path.join(root, LANDINGS_FILE);
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  }
  console.log(
    opts.json
      ? JSON.stringify(rows)
      : `landing-telemetry: ${rows.length} row(s)${opts.dryRun || opts.fixture ? " (not written)" : ""}`,
  );
  return 0;
}

// Run only as a CLI (realpath, so a junctioned path still runs): the scoreboard imports this module.
const isCli = () => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};
if (process.argv[1] && isCli()) {
  process.exitCode = await main(process.argv.slice(2));
}
