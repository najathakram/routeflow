// Bug ids other lanes already hold (B1585). `bugs.mjs file` minted max+1 over its own tree and checked
// only origin/master (register-freshness.mjs), so two trees level with master minted the SAME id: three
// lanes filed B1580 within 30 minutes on 12-02, and two filed B1582. Two more sources now count:
//
//  1. A machine-local claim ledger, ~/.routeflow/bug-ids/<id>, one file per id, created with O_EXCL.
//     Two trees on one machine can never take the same id, pushed or not.
//  2. The ids open PRs add, from ONE GraphQL query (the open-PR block light-check's bug-id-collision.mjs
//     uses). Covers ids taken on another machine once their PR is open.
//
// A pushed branch with no PR yet and an unpushed tree on another machine stay invisible; light-check's
// collision check still catches those at PR time.
//
// Fail closed: a failed query refuses the mint, like the freshness check. Test seams, honoured only
// under BUGS_SELF_TEST=1: BUGS_ID_CLAIMS_DIR (the ledger) and BUGS_OPEN_PRS_FILE (a canned GraphQL
// response). A self-test run that reaches this code without both fails rather than touch the real
// ledger or call GitHub.
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { OPEN_PRS_QUERY, addedIds } from "../ci/bug-id-collision.mjs";

const ID_RE = /^B(\d+)$/;
const GH_TIMEOUT_MS = 30_000;

const selfTest = (env) => env.BUGS_SELF_TEST === "1";

/** The claim ledger directory. */
export function claimsDirFor(env) {
  if (selfTest(env)) {
    if (!env.BUGS_ID_CLAIMS_DIR)
      throw new Error("bug-id claims: a self-test run must set BUGS_ID_CLAIMS_DIR");
    return env.BUGS_ID_CLAIMS_DIR;
  }
  return join(homedir(), ".routeflow", "bug-ids");
}

/** The highest id claimed on this machine, as a number (0 for none). */
export function claimedMax(dir) {
  let names = [];
  try {
    names = readdirSync(dir);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  return names.reduce((m, n) => Math.max(m, Number(ID_RE.exec(n)?.[1] ?? 0)), 0);
}

/**
 * Take `id` for this tree. { ok: true } when the claim is new; { ok: false, holder } when another run
 * already holds it (holder is the claim's JSON, or null if unreadable).
 */
export function claimId(dir, id, who) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, id);
  let fd;
  try {
    fd = openSync(file, "wx");
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    let holder = null;
    try {
      holder = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      /* a claim mid-write or hand-made: still taken */
    }
    return { ok: false, holder };
  }
  try {
    writeSync(fd, JSON.stringify({ id, at: new Date().toISOString(), ...who }) + "\n");
  } finally {
    closeSync(fd);
  }
  return { ok: true };
}

/** Claim the first free id above `floor`; returns the id. */
export function claimNext(dir, floor, who) {
  for (let n = Math.max(floor, claimedMax(dir)) + 1; ; n++) {
    const id = `B${n}`;
    if (claimId(dir, id, who).ok) return id;
  }
}

/** Parse a GraphQL `data` for the open-PR query: { ids: Map<id, pr numbers>, warnings }. */
export function openPrClaims(data, bugsDir) {
  const prs = data?.repository?.pullRequests;
  if (!prs) throw new Error("the open-PR query returned no pullRequests");
  const ids = new Map();
  const warnings = [];
  if (prs.pageInfo?.hasNextPage) warnings.push("more than 100 open PRs: only the oldest 100 read");
  for (const p of prs.nodes ?? []) {
    if (p.files?.pageInfo?.hasNextPage)
      warnings.push(`#${p.number} changes more than 100 files: only its first 100 read`);
    for (const id of addedIds(p.files, bugsDir)) ids.set(id, [...(ids.get(id) ?? []), p.number]);
  }
  return { ids, warnings };
}

const ghGraphql = (repoDir) => {
  // {owner}/{repo} are gh placeholders, filled from the repo in the working directory.
  const r = spawnSync(
    "gh",
    ["api", "graphql", "-F", "owner={owner}", "-F", "name={repo}", "-f", `query=${OPEN_PRS_QUERY}`],
    {
      cwd: repoDir,
      encoding: "utf8",
      timeout: GH_TIMEOUT_MS,
      env: { ...process.env, GH_PROMPT_DISABLED: "1" },
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (r.error) throw new Error(`gh api graphql: ${r.error.message}`);
  if (r.status !== 0)
    throw new Error(
      `gh api graphql exited ${r.status}: ${String(r.stderr).trim().split(/\r?\n/)[0]}`,
    );
  return r.stdout;
};

/** Read the ids open PRs add. Throws on any failure (the caller refuses the mint). */
export function readOpenPrClaims({ env, repoDir, bugsDir }) {
  let raw;
  if (selfTest(env)) {
    if (!env.BUGS_OPEN_PRS_FILE)
      throw new Error("bug-id claims: a self-test run must set BUGS_OPEN_PRS_FILE");
    raw = readFileSync(env.BUGS_OPEN_PRS_FILE, "utf8");
  } else raw = ghGraphql(repoDir);
  const body = JSON.parse(raw);
  if (body.errors?.length) throw new Error(body.errors.map((e) => e.message).join("; "));
  return openPrClaims(body.data, bugsDir);
}

/** The highest id open PRs add, as a number (0 for none). */
export const prMax = (ids) =>
  [...ids.keys()].reduce((m, id) => Math.max(m, Number(ID_RE.exec(id)?.[1] ?? 0)), 0);
