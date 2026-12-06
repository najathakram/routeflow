// Review verdicts as readers post them: a PR comment whose FIRST line is the canonical verdict line.
//   VERDICT R-<n> · <seat> · #<pr> at <full 40-char head sha> · PASS|FAIL
// An optional "(...)" may follow the R number ("VERDICT R-548 (delta re-read) · pc-7 · ..."); "|" may stand in
// for "·"; the line may be wrapped in ** for bold. Anything else (a short sha, no R number, "R-585 PASS #N")
// is not a verdict for the desk. Only comments by repo members count (author_association), because the repo
// is public during CI windows and anyone can comment there. A member's comment whose first line starts with
// VERDICT and names this PR but does not parse is MALFORMED: the desk refuses on it (fail closed), never skips it.
// R ids: R-<n> with an optional delta suffix, a letter and optional digits (R-646d, R-597d2). An optional
// trailing "· sess=<session id>" names the reader's session, so the desk can refuse a read from the session
// that built the head (record-builder.mjs records it).
// Shared by merge-desk.mjs (the merge gate) and review-queue.mjs (who still needs to read what).

export const TRUSTED_AUTHORS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
export const R_ID = String.raw`R-\d+(?:[a-z]\d*)?`;
export const R_ID_RE = new RegExp(`^${R_ID}$`);

const SEP = String.raw`\s*[·|]\s*`;
export const VERDICT_RE = new RegExp(
  String.raw`^\**\s*VERDICT\s+(${R_ID})(?![\w-])(?:\s*\([^)\n]*\))?` +
    SEP +
    String.raw`([\w.-]+(?:\s*\([^)\n]*\))?)` +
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
export const listVerdicts = (gh, repo, n) => readVerdictComments(gh, repo, n).verdicts;

/**
 * A member's first line that starts with VERDICT and names this PR (or no PR number at all) but does not parse.
 * Returns the line, or null.
 */
export function malformedVerdict(body, n) {
  const first = String(body).split(/\r?\n/, 1)[0].trim();
  if (!/^\**\s*VERDICT\b/i.test(first) || parseVerdict(first)) return null;
  const names = new RegExp(`#${Number(n)}(?!\\d)`).test(first) || !/#\d+/.test(first);
  return names ? first : null;
}

/**
 * Every token in a malformed line that could be a sha (lowercase): a run of 7+ hex characters with no letter or
 * digit on either side and no "#" before it. Over-inclusive on purpose: "R-1764612345678d", "defaced" and
 * "at 20261201" all count, so they keep the line blocking (see malformedBlocks).
 */
export function malformedShas(line) {
  return (String(line).match(/(?<![#0-9a-z])[0-9a-f]{7,}(?![0-9a-z])/gi) ?? []).map((t) =>
    t.toLowerCase(),
  );
}

/**
 * A malformed line blocks head `sha` unless EVERY sha-like token it carries is a full 40-hex sha other than the
 * head (a stale line about an older head must not block forever). Anything shorter, or no sha at all, blocks.
 */
export function malformedBlocks(m, sha) {
  const head = String(sha).toLowerCase();
  const shas = malformedShas(m.line);
  return !(shas.length > 0 && shas.every((s) => s.length === 40 && s !== head));
}

/**
 * The captures comment for a UI PR, machine-checkable on its FIRST LINE only (lead, 2026-12-02):
 *   CAPTURES · #<pr> at <40-char sha> · 1440,768,390 · host=<machine> · os=<os> · chromium=<version>
 * ("|" may stand in for "·", the line may be wrapped in **). The body below it is for people. It counts only at the
 * exact head, for this PR, with every width listed and host, os and chromium filled in. Returns { ok, why }.
 */
const CAPTURES_LINE = new RegExp(
  String.raw`^\**\s*CAPTURES${SEP}#(\d+)\s+at\s+([0-9a-f]{40})${SEP}([0-9,\s]+?)${SEP}host=([^·|]*?)${SEP}os=([^·|]*?)${SEP}chromium=([^·|*]*?)\**\s*$`,
  "i",
);
export const isCapturesLine = (line) => /^\**\s*CAPTURES\b/i.test(String(line ?? "").trim());
export function capturesOk(body, n, sha, widths = [1440, 768, 390]) {
  const first = String(body ?? "")
    .split(/\r?\n/, 1)[0]
    .trim();
  if (!isCapturesLine(first)) return { ok: false, why: "first line is not a CAPTURES line" };
  const m = CAPTURES_LINE.exec(first);
  if (!m)
    return {
      ok: false,
      why: "first line does not match: CAPTURES · #<pr> at <40-char sha> · 1440,768,390 · host=… · os=… · chromium=…",
    };
  const [, pr, at, listed, host, os, chromium] = m;
  if (Number(pr) !== Number(n)) return { ok: false, why: `names #${pr}, not #${n}` };
  if (at.toLowerCase() !== String(sha).toLowerCase())
    return { ok: false, why: `at ${at.slice(0, 10)}, not the head ${String(sha).slice(0, 10)}` };
  const have = new Set(listed.split(",").map((w) => Number(w.trim())));
  const missing = widths.filter((w) => !have.has(w));
  if (missing.length) return { ok: false, why: `missing width ${missing.join(", ")}` };
  const empty = Object.entries({ host, os, chromium })
    .filter(([, v]) => !v.trim())
    .map(([k]) => k);
  if (empty.length) return { ok: false, why: `${empty.join(", ")} not filled in` };
  return { ok: true, why: "" };
}

/**
 * Ids of comments whose body holds more than one VERDICT line. The gate parses only the FIRST line of a comment, so
 * the second verdict never counts (lead-digest flags these; carry.mjs posts one comment per verdict).
 */
export const multiVerdictComments = (comments) =>
  comments
    .filter(
      (c) =>
        String(c.body)
          .split(/\r?\n/)
          .filter((l) => /^\**\s*VERDICT\b/i.test(l.trim())).length > 1,
    )
    .map((c) => c.id);

/** { verdicts, malformed: [{ line, at, id }], captures: [{ body, at, id }], multi: [id] } from the trusted comments on PR n, oldest first. */
export function readVerdictComments(gh, repo, n) {
  const out = gh([
    "api",
    "--paginate",
    `repos/${repo}/issues/${n}/comments?per_page=100`,
    "--jq",
    ".[] | [.id, .created_at, .author_association, .body] | @json",
  ]);
  const verdicts = [];
  const malformed = [];
  const captures = [];
  const multi = [];
  for (const l of String(out).split("\n")) {
    if (!l.trim()) continue;
    const [id, at, assoc, body] = JSON.parse(l);
    if (!TRUSTED_AUTHORS.has(assoc)) continue;
    if (multiVerdictComments([{ id, body }]).length) multi.push(id);
    const v = parseVerdict(body);
    if (v && v.pr === Number(n)) verdicts.push({ ...v, at, id });
    const bad = malformedVerdict(body, n);
    if (bad) malformed.push({ line: bad.slice(0, 160), at, id });
    if (isCapturesLine(String(body).split(/\r?\n/, 1)[0])) captures.push({ body, at, id });
  }
  return { verdicts, malformed, captures, multi };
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
