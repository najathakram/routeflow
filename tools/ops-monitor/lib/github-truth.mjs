// L5a: an item's PR facts come from GitHub, not from what an agent typed. The collector's one
// GraphQL poll already asks for the fields `gh pr list --json` returns (state, head sha, mergeable,
// the check rollup, the merge commit and its commit statuses). This module turns that answer into
// one row per PR and lets the snapshot say "not measured" whenever the poll is failing or old, so
// the board never keeps showing the last good green. Pure: no IO except servingCommit's injected
// HEAD reader.

/** The four Railway commit statuses on a merge commit; all SUCCESS means the merge is live. */
export const LIVE_CONTEXTS = [
  "routeflow - @routeflow/api",
  "routeflow - @routeflow/web",
  "routeflow - @routeflow/mobile",
  "routeflow - routeflow",
];
export const NOT_MEASURED = "not measured";

const SHA_RE = /^[0-9a-f]{40}$/;
const lower = (v) => (typeof v === "string" && v ? v.toLowerCase() : null);

/** GraphQL statusCheckRollup.state → success | failure | pending | none. */
export function checkResult(state) {
  switch (state) {
    case "SUCCESS":
      return "success";
    case "FAILURE":
    case "ERROR":
      return "failure";
    case "PENDING":
    case "EXPECTED":
      return "pending";
    default:
      return "none";
  }
}

const RUN_FAIL = new Set([
  "FAILURE",
  "ERROR",
  "CANCELLED",
  "TIMED_OUT",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
]);
const RUN_OK = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

/**
 * `gh pr list --json statusCheckRollup` (a list of CheckRun / StatusContext entries) → the same
 * word checkResult gives, folded the way GitHub folds a rollup: any failure wins, then anything
 * still running, then success. Used by the proof to compare against GitHub's own answer.
 */
export function ghRollupResult(list) {
  const rows = Array.isArray(list) ? list.filter(Boolean) : [];
  if (rows.length === 0) return "none";
  let pending = false;
  for (const r of rows) {
    const word = r.__typename === "StatusContext" || (r.state && !r.status) ? r.state : null;
    if (word) {
      if (word === "FAILURE" || word === "ERROR") return "failure";
      if (word !== "SUCCESS") pending = true;
      continue;
    }
    if (r.status !== "COMPLETED") {
      pending = true;
      continue;
    }
    if (RUN_FAIL.has(r.conclusion)) return "failure";
    if (!RUN_OK.has(r.conclusion)) pending = true;
  }
  return pending ? "pending" : "success";
}

/** Commit status contexts on a merge commit → { live, waiting: the LIVE_CONTEXTS not yet SUCCESS }. */
export function liveOf(contexts) {
  const state = new Map();
  for (const c of Array.isArray(contexts) ? contexts : []) {
    // GraphQL says "SUCCESS", the REST status API says "success": compare without case.
    if (c && typeof c.context === "string")
      state.set(c.context, String(c.state ?? "").toUpperCase());
  }
  const waiting = LIVE_CONTEXTS.filter((name) => state.get(name) !== "SUCCESS");
  return { live: waiting.length === 0, waiting };
}

/** The collector's GraphQL answer → Map<number, { number, state, headSha, mergeable, checks, mergeSha, live, waiting }>. */
export function parsePrTruth(json) {
  const repo = json?.data?.repository ?? json?.repository ?? {};
  const out = new Map();
  for (const n of (repo.open?.nodes ?? []).filter(Boolean)) {
    out.set(n.number, {
      number: n.number,
      state: lower(n.state) ?? "open",
      headSha: n.headRefOid ?? null,
      mergeable: lower(n.mergeable),
      checks: checkResult(n.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null),
      mergeSha: null,
      live: null,
      waiting: [],
    });
  }
  for (const n of (repo.merged?.nodes ?? []).filter(Boolean)) {
    const l = liveOf(n.mergeCommit?.status?.contexts);
    out.set(n.number, {
      number: n.number,
      state: lower(n.state) ?? "merged",
      headSha: n.headRefOid ?? null,
      mergeable: null,
      checks: null,
      mergeSha: n.mergeCommit?.oid ?? null,
      live: l.live,
      waiting: l.waiting,
    });
  }
  return out;
}

/** Is the github source good enough to show? ok, and no older than intervalSec × factor. */
export function truthFresh(src, nowMs, factor = 3) {
  if (!src?.ok || typeof src.at !== "number") return false;
  const intervalSec = typeof src.intervalSec === "number" ? src.intervalSec : 60;
  return nowMs - src.at <= intervalSec * factor * 1000;
}

/** An item's linked PR numbers → what GitHub says about each, or "not measured". */
export function itemGithub(prNumbers, truth, fresh) {
  if (!fresh || !(truth instanceof Map)) return { measured: false, label: NOT_MEASURED, prs: [] };
  const nums = [...new Set((prNumbers ?? []).map(Number).filter(Number.isInteger))];
  return {
    measured: true,
    prs: nums.map((n) => truth.get(n) ?? { number: n, measured: false, label: NOT_MEASURED }),
  };
}

/** The commit this monitor is serving: Railway's deploy sha, else the checkout's HEAD, else null. */
export function servingCommit(env = process.env, readHead = () => null) {
  const fromEnv = String(env?.RAILWAY_GIT_COMMIT_SHA ?? "").trim();
  if (SHA_RE.test(fromEnv)) return fromEnv;
  try {
    const head = String(readHead() ?? "").trim();
    return SHA_RE.test(head) ? head : null;
  } catch {
    return null;
  }
}

/**
 * The proof: our rows against `gh pr list --json number,state,headRefOid,mergeable,statusCheckRollup,mergeCommit`.
 * Compares state, head sha, merge sha and, for open PRs, mergeable and checks. Mergeable is skipped
 * when either side says UNKNOWN (GitHub is still computing it).
 */
export function compareTruth(ours, ghList) {
  const mismatches = [];
  let compared = 0;
  let matched = 0;
  for (const g of ghList ?? []) {
    const o = ours.get(g.number);
    compared += 1;
    if (!o) {
      mismatches.push({ number: g.number, field: "missing", ours: null, github: g.state });
      continue;
    }
    const pairs = [
      ["state", o.state, lower(g.state)],
      ["headSha", o.headSha, g.headRefOid ?? null],
      ["mergeSha", o.mergeSha, g.mergeCommit?.oid ?? null],
    ];
    if (o.state === "open") {
      const gm = lower(g.mergeable);
      if (o.mergeable !== "unknown" && gm !== "unknown") pairs.push(["mergeable", o.mergeable, gm]);
      pairs.push(["checks", o.checks, ghRollupResult(g.statusCheckRollup)]);
    }
    const bad = pairs.filter(([, a, b]) => a !== b);
    if (bad.length === 0) matched += 1;
    for (const [field, a, b] of bad)
      mismatches.push({ number: g.number, field, ours: a, github: b });
  }
  return { compared, matched, mismatches };
}
