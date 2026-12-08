// Bug ids other lanes already hold (B1585). `bugs.mjs file` minted max+1 over its own tree and checked
// only origin/master (register-freshness.mjs), so two trees level with master minted the SAME id: three
// lanes filed B1580 within 30 minutes on 12-02, and two filed B1582. Two more sources now count:
//
//  1. A machine-local claim ledger, ~/.routeflow/bug-ids/<id>, one file per id, created with O_EXCL.
//     Two trees on one machine can never take the same id, pushed or not. The lead reserves an id for a
//     lane with a claim whose `tree` is "lead"; that lane takes it with `--id`.
//  2. The ids open PRs add, read with GraphQL 100 PRs a page (about 1 point a page). Covers ids taken on
//     another machine once their PR is open.
//
// A pushed branch with no PR yet and an unpushed tree on another machine stay invisible; light-check's
// collision check (scripts/ci/bug-id-collision.mjs) still catches those at PR time. That check imports
// the PR-file fragment and the id parsers from HERE: scripts/lib never imports scripts/ci (the plane
// golden builds its tree from scripts/campaign and scripts/lib only).
//
// Fail closed: a failed read, or more open PRs than MAX_PR_PAGES pages, refuses the mint, like the
// freshness check. Test seams, honoured only under BUGS_SELF_TEST=1: BUGS_ID_CLAIMS_DIR (the ledger) and
// BUGS_OPEN_PRS_FILE (one canned GraphQL response, or an array of them, one per page). A self-test run
// that reaches this code without both fails rather than touch the real ledger or call GitHub.
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const ID_RE = /^B(\d+)$/;
const GH_TIMEOUT_MS = 30_000;
export const MAX_PR_PAGES = 10; // 1,000 open PRs; past that the mint refuses rather than guess
export const LEAD_TREE = "lead"; // a lead reservation's `tree`

const selfTest = (env) => env.BUGS_SELF_TEST === "1";

// ---- Shared with light-check's bug-id-collision.mjs -------------------------------------------------------

const escapeRe = (t) => t.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** The bug ids among these repo paths (files directly in `dir`), sorted and unique. */
export const bugIdsIn = (paths, dir) => {
  const re = new RegExp(`^${escapeRe(dir)}/(B\\d+)\\.md$`);
  return [...new Set(paths.map((p) => re.exec(p)?.[1]).filter(Boolean))].sort();
};

/** The bug ids a PR's `files` connection ADDS in `dir`. */
export const addedIds = (files, dir) =>
  bugIdsIn(
    (files?.nodes ?? []).filter((f) => f.changeType === "ADDED").map((f) => f.path),
    dir,
  );

/** One open PR's number, head and changed files, as both the mint and the CI check read them. */
export const PR_FILES_NODES = `nodes {
        number
        headRefOid
        files(first: 100) {
          pageInfo {
            hasNextPage
          }
          nodes {
            path
            changeType
          }
        }
      }`;

/** The mint's query: one page of open PRs, oldest first, from `$after`. */
export const OPEN_PRS_PAGE_QUERY = `query ($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 100, after: $after, orderBy: { field: CREATED_AT, direction: ASC }) {
      pageInfo {
        hasNextPage
        endCursor
      }
      ${PR_FILES_NODES}
    }
  }
}`;

// ---- The claim ledger -----------------------------------------------------------------------------------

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

const claimBody = (id, who, extra = {}) =>
  JSON.stringify({ id, at: new Date().toISOString(), ...who, ...extra }) + "\n";

const readHolder = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null; // a claim mid-write or hand-made: still taken
  }
};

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
    return { ok: false, holder: readHolder(file) };
  }
  try {
    writeSync(fd, claimBody(id, who));
  } finally {
    closeSync(fd);
  }
  return { ok: true };
}

/**
 * Take a SPECIFIC id (`--id`). A new claim, a claim this tree already holds (a re-run), or a lead
 * reservation ({ tree: "lead" }) is ok; the lead's claim is rewritten to this tree, so a second tree
 * is then refused. Anything else is { ok: false, holder }.
 */
export function claimExplicitId(dir, id, who) {
  const c = claimId(dir, id, who);
  if (c.ok) return { ok: true };
  const tree = c.holder?.tree;
  if (tree && tree === who.tree) return { ok: true, retaken: true };
  if (tree === LEAD_TREE) {
    writeFileSync(join(dir, id), claimBody(id, who, { assignedBy: LEAD_TREE }));
    return { ok: true, fromLead: true };
  }
  return c;
}

/** Claim the first free id above `floor`; returns the id. */
export function claimNext(dir, floor, who) {
  for (let n = Math.max(floor, claimedMax(dir)) + 1; ; n++) {
    const id = `B${n}`;
    if (claimId(dir, id, who).ok) return id;
  }
}

// ---- The ids open PRs add ---------------------------------------------------------------------------------

/** Parse the open-PR pages ([pullRequests]): { ids: Map<id, pr numbers>, warnings }. */
export function openPrClaims(pages, bugsDir) {
  const ids = new Map();
  const warnings = [];
  for (const prs of pages)
    for (const p of prs.nodes ?? []) {
      if (p.files?.pageInfo?.hasNextPage)
        warnings.push(`#${p.number} changes more than 100 files: only its first 100 read`);
      for (const id of addedIds(p.files, bugsDir)) ids.set(id, [...(ids.get(id) ?? []), p.number]);
    }
  return { ids, warnings };
}

const ghGraphqlPage = (repoDir) => (after) => {
  // {owner}/{repo} are gh placeholders, filled from the repo in the working directory.
  const args = ["api", "graphql", "-F", "owner={owner}", "-F", "name={repo}"];
  if (after) args.push("-f", `after=${after}`);
  args.push("-f", `query=${OPEN_PRS_PAGE_QUERY}`);
  const r = spawnSync("gh", args, {
    cwd: repoDir,
    encoding: "utf8",
    timeout: GH_TIMEOUT_MS,
    env: { ...process.env, GH_PROMPT_DISABLED: "1" },
    maxBuffer: 16 * 1024 * 1024,
  });
  if (r.error) throw new Error(`gh api graphql: ${r.error.message}`);
  if (r.status !== 0)
    throw new Error(
      `gh api graphql exited ${r.status}: ${String(r.stderr).trim().split(/\r?\n/)[0]}`,
    );
  return r.stdout;
};

const seamPages = (file) => {
  const all = JSON.parse(readFileSync(file, "utf8"));
  const pages = Array.isArray(all) ? all : [all];
  let i = 0;
  return () => JSON.stringify(pages[Math.min(i++, pages.length - 1)]);
};

/** Read the ids every open PR adds, page by page. Throws on any failure (the caller refuses the mint). */
export function readOpenPrClaims({ env, repoDir, bugsDir }) {
  let fetchPage;
  if (selfTest(env)) {
    if (!env.BUGS_OPEN_PRS_FILE)
      throw new Error("bug-id claims: a self-test run must set BUGS_OPEN_PRS_FILE");
    fetchPage = seamPages(env.BUGS_OPEN_PRS_FILE);
  } else fetchPage = ghGraphqlPage(repoDir);
  const pages = [];
  let after = null;
  for (let n = 0; ; n++) {
    if (n === MAX_PR_PAGES)
      throw new Error(`more than ${MAX_PR_PAGES * 100} open PRs; not all could be read`);
    const body = JSON.parse(fetchPage(after));
    if (body.errors?.length) throw new Error(body.errors.map((e) => e.message).join("; "));
    const prs = body.data?.repository?.pullRequests;
    if (!prs) throw new Error("the open-PR query returned no pullRequests");
    pages.push(prs);
    if (!prs.pageInfo?.hasNextPage) break;
    after = prs.pageInfo.endCursor;
    if (!after) throw new Error("the open-PR query said there is a next page but gave no cursor");
  }
  return openPrClaims(pages, bugsDir);
}

/** The highest id open PRs add, as a number (0 for none). */
export const prMax = (ids) =>
  [...ids.keys()].reduce((m, id) => Math.max(m, Number(ID_RE.exec(id)?.[1] ?? 0)), 0);
