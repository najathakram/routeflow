#!/usr/bin/env node
// Bug-id collision check (light-check, pull_request only).
//
// WHY (2026-12-02): bug ids collided twice in one night. Two lanes picked B1543/B1544 on unpushed branches,
// then a third did the same, and each found out only after a merge. A new bug file `B<n>.md` in the register's
// bugs/ folder that this PR ADDS fails the check when B<n> is already on master, or when an OLDER open PR (lower number) adds
// it too: the first PR opened keeps the id, and the newer one renames.
//
// Rate limits (lead's standing rule, 12-02: the shared REST limit hit 0): ONE GraphQL query per run, and none at
// all when the PR touches no bug file. The query reads master's bug folder, this PR's changed files and the
// oldest 100 open PRs with up to 100 changed files each (about 1 GraphQL point). If there are more open
// PRs or files than that, the check warns loudly; it never pages.
//
// Env: GH_TOKEN, GITHUB_REPOSITORY, PR_NUMBER. Plain node (fetch), no dependencies: light-check installs nothing.
// Exit 0 ok, 1 collision or unchecked.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { REPO_ROOT, registrySource } from "../lib/registry-root.mjs";
// The id parsers and the PR-file fragment live in scripts/lib (bug-id-claims.mjs), shared with the mint in
// `bugs.mjs file` (B1585), so the check here and the mint there read an open PR the same way.
import { PR_FILES_NODES, addedIds, bugIdsIn } from "../lib/bug-id-claims.mjs";

// Where the register's bug files sit in THIS repo, from the one module that knows (registry-root.mjs).
// null once the register lives in its own clone (B1-c): then no PR here adds a bug file, and the check
// has nothing to do.
const SOURCE = registrySource();
export const BUGS_DIR = SOURCE.repoDir === REPO_ROOT ? `${SOURCE.prefix}/bugs` : null;

/** The bug ids among these repo paths (files directly in `dir`), sorted and unique. */
export const bugIds = (paths, dir = BUGS_DIR) => bugIdsIn(paths, dir);

const OPEN_PRS = `pullRequests(states: OPEN, first: 100, orderBy: { field: CREATED_AT, direction: ASC }) {
      pageInfo {
        hasNextPage
      }
      ${PR_FILES_NODES}
    }`;

export const queryFor = (dir) => `query ($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    object(expression: "master:${dir}") {
      ... on Tree {
        entries {
          name
        }
      }
    }
    pullRequest(number: $number) {
      headRefName
      body
      commits(last: 100) {
        totalCount
        nodes {
          commit {
            oid
          }
        }
      }
      files(first: 100) {
        pageInfo {
          hasNextPage
        }
        nodes {
          path
          changeType
        }
      }
    }
    ${OPEN_PRS}
  }
}`;
export const QUERY = BUGS_DIR && queryFor(BUGS_DIR);

// A merge-train PR (branch train/<name>) carries its members' commits, so each member it lists in its body
// ("- #N @ <full sha>", the train tool's member line) is an older open PR adding the same ids. A listed PR is
// skipped only when the line's sha is that PR's current head AND a commit this branch carries (R-1433): a typo'd
// number, a member that moved since the train was cut, or the stale line of a member dropped on conflict skips
// nothing. Master and every other open PR still count. Read only on a train/ branch.
const TRAIN_MEMBER = /^- #(\d+) @ ([0-9a-f]{7,40})\b/gm;
export function trainMembers(pr, openPrs = []) {
  const skip = new Set();
  const refused = [];
  if (!(pr?.headRefName ?? "").startsWith("train/")) return { skip, refused, partial: false };
  const carried = new Set((pr.commits?.nodes ?? []).map((n) => n.commit?.oid).filter(Boolean));
  const partial = (pr.commits?.totalCount ?? 0) > carried.size;
  for (const [, num, sha] of String(pr.body ?? "").matchAll(TRAIN_MEMBER)) {
    const n = Number(num);
    const open = openPrs.find((p) => p.number === n);
    if (open && open.headRefOid !== sha)
      refused.push(`#${n} @ ${sha.slice(0, 10)} is not its head`);
    else if (!carried.has(sha))
      refused.push(`#${n} @ ${sha.slice(0, 10)} is not carried by this branch`);
    else skip.add(n);
  }
  return { skip, refused, partial };
}

/**
 * `changed`: this PR's changed paths from the local checkout (any status), used only to skip the query when no
 * bug file is touched. Returns { ok, lines }.
 */
export async function run({ env, changed, graphql, bugsDir = BUGS_DIR }) {
  if (!bugsDir)
    return {
      ok: true,
      lines: ["bug-id check: the register is not in this repo; nothing to check"],
    };
  if (bugIds(changed, bugsDir).length === 0)
    return { ok: true, lines: ["bug-id check: no bug file in this PR"] };
  const number = Number(env.PR_NUMBER);
  const [owner, name] = String(env.GITHUB_REPOSITORY).split("/");
  let data;
  try {
    data = await graphql(queryFor(bugsDir), { owner, name, number });
  } catch (e) {
    return {
      ok: false,
      lines: [
        `::error title=Bug ids::could not check this PR's bug ids (${e.message}); re-run the job`,
      ],
    };
  }
  const repo = data.repository;
  const lines = [];
  const truncated = [
    repo.pullRequests.pageInfo.hasNextPage &&
      "more than 100 open PRs (only the oldest 100 are checked)",
    repo.pullRequest?.files?.pageInfo?.hasNextPage &&
      "this PR changes more than 100 files (only the first 100 are checked)",
    ...repo.pullRequests.nodes
      .filter((p) => p.files?.pageInfo?.hasNextPage)
      .map((p) => `#${p.number} changes more than 100 files (only its first 100 are checked)`),
  ].filter(Boolean);
  for (const t of truncated) lines.push(`::warning title=Bug ids::${t}`);
  // This PR's own changed files come from the query when it is in it; the open-PR list as a fallback.
  const self =
    repo.pullRequest?.files ?? repo.pullRequests.nodes.find((p) => p.number === number)?.files;
  const mine = addedIds(self, bugsDir);
  const onMaster = new Set(
    (repo.object?.entries ?? []).map((e) => /^(B\d+)\.md$/.exec(e.name)?.[1]).filter(Boolean),
  );
  const train = trainMembers(repo.pullRequest, repo.pullRequests.nodes);
  const members = train.skip;
  if (train.partial)
    lines.push(
      "::warning title=Bug ids::this train has more than 100 commits (only the last 100 are read); a member outside them is not skipped",
    );
  for (const why of train.refused)
    lines.push(`::warning title=Bug ids::train member line ${why}; it is checked like any open PR`);
  if (members.size)
    lines.push(
      `bug-id check: train members skipped: ${[...members].map((n) => `#${n}`).join(", ")}`,
    );
  const collisions = [];
  for (const id of mine) {
    if (onMaster.has(id)) collisions.push(`${id} is already on master`);
    for (const p of repo.pullRequests.nodes)
      if (p.number < number && !members.has(p.number) && addedIds(p.files, bugsDir).includes(id))
        collisions.push(`${id} is also added by the older open PR #${p.number}`);
  }
  for (const c of collisions)
    lines.push(`::error title=Bug ids::${c}. Pick the next free id (the older claim keeps it).`);
  if (!collisions.length)
    lines.push(`bug-id check: ${mine.length ? mine.join(", ") : "no new"} id(s) free`);
  return { ok: collisions.length === 0, lines };
}

async function main() {
  const env = process.env;
  // The merge checkout's first parent is the base: HEAD^1..HEAD is this PR's change (fetch-depth: 2).
  const changed = BUGS_DIR
    ? execFileSync("git", ["diff", "--name-only", "HEAD^1", "HEAD", "--", BUGS_DIR], {
        encoding: "utf8",
      })
        .split("\n")
        .filter(Boolean)
    : [];
  const graphql = async (query, variables) => {
    const res = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers: { authorization: `Bearer ${env.GH_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    if (body.errors?.length) throw new Error(body.errors.map((e) => e.message).join("; "));
    return body.data;
  };
  const r = await run({ env, changed, graphql });
  for (const l of r.lines) console.log(l);
  return r.ok ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.exitCode = await main();
}
