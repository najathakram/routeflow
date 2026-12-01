// Review verdicts as readers post them: a PR comment whose FIRST line is the canonical verdict line.
//   VERDICT R-<n> · <seat> · #<pr> at <full 40-char head sha> · PASS|FAIL
// An optional "(...)" may follow the R number ("VERDICT R-548 (delta re-read) · pc-7 · ..."); "|" may stand in
// for "·"; the line may be wrapped in ** for bold. Anything else (a short sha, no R number, "R-585 PASS #N")
// is not a verdict for the desk. An optional trailing "· sess=<session id>" names the reader's session, so the
// desk can refuse a read from the session that built the head (record-builder.mjs records it). Only comments by repo members count (author_association), because the repo
// is public during CI windows and anyone can comment there.
// Shared by merge-desk.mjs (the merge gate) and review-queue.mjs (who still needs to read what).

export const TRUSTED_AUTHORS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

const SEP = String.raw`\s*[·|]\s*`;
export const VERDICT_RE = new RegExp(
  String.raw`^\**\s*VERDICT\s+(R-\d+)(?:\s*\([^)\n]*\))?` +
    SEP +
    String.raw`([\w.-]+)` +
    SEP +
    String.raw`#(\d+)\s+at\s+([0-9a-f]{40})` +
    SEP +
    String.raw`\**\s*(PASS|FAIL)\b` +
    String.raw`(?:${SEP}sess=([\w-]{4,60}))?`,
);

/** Parse one comment body. Returns { reviewer, seat, pr, sha, verdict } or null. First line only. */
export function parseVerdict(body = "") {
  const first = String(body).split(/\r?\n/, 1)[0].trim();
  const m = VERDICT_RE.exec(first);
  if (!m) return null;
  return {
    reviewer: m[1],
    seat: m[2],
    pr: Number(m[3]),
    sha: m[4],
    verdict: m[5],
    session: m[6] ?? null,
  };
}

/** Every trusted verdict comment on PR n, oldest first: [{ reviewer, seat, pr, sha, verdict, at, id }]. */
export function listVerdicts(gh, repo, n) {
  const out = gh([
    "api",
    "--paginate",
    `repos/${repo}/issues/${n}/comments?per_page=100`,
    "--jq",
    ".[] | [.id, .created_at, .author_association, .body] | @json",
  ]);
  const rows = [];
  for (const l of String(out).split("\n")) {
    if (!l.trim()) continue;
    const [id, at, assoc, body] = JSON.parse(l);
    if (!TRUSTED_AUTHORS.has(assoc)) continue;
    const v = parseVerdict(body);
    if (v && v.pr === Number(n)) rows.push({ ...v, at, id });
  }
  return rows;
}

/**
 * Reads on one sha (verdicts oldest first). Keyed by R id AND seat, so a reused R id from another seat can never
 * overwrite a FAIL. fails: seats whose latest verdict on the sha is FAIL; a seat's FAIL blocks until that SAME
 * seat posts a newer PASS on the sha (any R id, e.g. its delta re-read). passes: latest PASS per R id + seat,
 * from seats whose latest verdict is PASS.
 */
export function readsAt(verdicts, sha) {
  const latest = new Map();
  const seatLast = new Map();
  for (const v of verdicts) {
    if (v.sha !== sha) continue;
    latest.set(`${v.reviewer}|${v.seat}`, v);
    seatLast.set(v.seat, v);
  }
  return {
    passes: [...latest.values()].filter(
      (v) => v.verdict === "PASS" && seatLast.get(v.seat).verdict === "PASS",
    ),
    fails: [...seatLast.values()].filter((v) => v.verdict === "FAIL"),
  };
}

/** Two reads are independent when they differ in reviewer id AND seat. Returns the largest such set (max 2). */
export function independentPasses(passes) {
  const out = [];
  for (const p of passes) {
    if (out.some((q) => q.reviewer === p.reviewer || q.seat === p.seat)) continue;
    out.push(p);
    if (out.length === 2) break;
  }
  return out;
}

/**
 * The base the PR's latest ci.yml pull_request run tested on: GitHub checks out refs/pull/N/merge and the
 * checkout step logs "HEAD is now at <short> Merge <head> into <base>". Reads one small job's log (Parity
 * first). Returns { base, runId } or { error }.
 */
export function testedBase(gh, repo, sha) {
  const runs = String(
    gh([
      "api",
      "--paginate",
      `repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`,
      "--jq",
      ".workflow_runs[] | [.id, .path, .event] | @json",
    ]),
  )
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l))
    .filter(([, p, e]) => p === ".github/workflows/ci.yml" && e === "pull_request")
    .map(([id]) => id);
  if (!runs.length) return { error: "no ci.yml pull_request run on this sha" };
  const runId = Math.max(...runs);
  const jobs = JSON.parse(gh(["api", `repos/${repo}/actions/runs/${runId}/jobs?per_page=100`]));
  const done = (jobs.jobs ?? []).filter((j) => j.conclusion === "success");
  const pick = done.find((j) => j.name === "Parity") ?? done[0];
  if (!pick) return { error: `run ${runId} has no successful job to read the tested base from` };
  // gh refuses raw job logs (ANSI colour) unless told to pass them through.
  const log = String(
    gh(["api", "--allow-escape-sequences", `repos/${repo}/actions/jobs/${pick.id}/logs`]),
  );
  const m = new RegExp(String.raw`Merge ${sha} into ([0-9a-f]{40})`).exec(log);
  if (!m)
    return { error: `run ${runId} job ${pick.name}: no "Merge ${sha.slice(0, 10)} into" line` };
  return { base: m[1], runId };
}
