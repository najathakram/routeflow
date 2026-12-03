// node --test scripts/ci/bug-id-collision.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { bugIds, run, QUERY, BUGS_DIR } from "./bug-id-collision.mjs";
import { REPO_ROOT, registrySource } from "../lib/registry-root.mjs";

// Paths come from registry-root.mjs, the one module that may name the register (registry-root self-test P1).
const bug = (id) => `${BUGS_DIR}/${id}.md`;
const files = (list) => ({ pageInfo: { hasNextPage: false }, nodes: list });
const added = (id) => ({ path: bug(id), changeType: "ADDED" });

/** One repository answer: master's bug files plus the open PRs (oldest first), each with its changed files. */
function world({ master = ["B1", "B1542"], prs, morePrs = false } = {}) {
  const calls = [];
  const data = {
    repository: {
      object: { entries: [...master.map((id) => ({ name: `${id}.md` })), { name: "_meta.json" }] },
      pullRequests: {
        pageInfo: { hasNextPage: morePrs },
        nodes: prs.map(({ number, changed, head }) => ({
          number,
          headRefOid: head,
          files: files(changed),
        })),
      },
    },
  };
  const graphql = async (query, variables) => {
    calls.push({ query, variables });
    return data;
  };
  return { graphql, calls };
}

// Two fixture PRs that picked the same new id: #10 (older) and #12 (newer) both add B1543.
const TWO = [
  { number: 10, changed: [added("B1543"), { path: "apps/a.ts", changeType: "MODIFIED" }] },
  { number: 11, changed: [{ path: bug("B1542"), changeType: "MODIFIED" }] },
  { number: 12, changed: [added("B1543"), added("B1600")] },
];
const env = (n) => ({ GITHUB_REPOSITORY: "acme/repo", PR_NUMBER: String(n) });

test("the bug folder comes from registry-root.mjs (tracked mode: <prefix>/bugs in this repo)", () => {
  const src = registrySource();
  assert.equal(src.repoDir, REPO_ROOT);
  assert.equal(BUGS_DIR, `${src.prefix}/bugs`);
});

test("bugIds: only B<digits>.md directly in the bug folder counts", () => {
  assert.deepEqual(
    bugIds([
      bug("B7"),
      bug("B12"),
      `${BUGS_DIR}/_meta.json`,
      `${BUGS_DIR}/sub/B8.md`,
      "docs/B9.md",
      bug("B7"),
    ]),
    ["B12", "B7"],
  );
});

test("with the register outside this repo (clone mode) the check passes and calls nothing", async () => {
  const { graphql, calls } = world({ prs: TWO });
  const r = await run({ env: env(12), changed: [bug("B1543")], graphql, bugsDir: null });
  assert.equal(r.ok, true);
  assert.equal(calls.length, 0);
  assert.match(r.lines.join("\n"), /not in this repo/);
});

test("the NEWER of two open PRs that add the same id fails, naming the older PR and the id", async () => {
  const { graphql } = world({ prs: TWO });
  const r = await run({ env: env(12), changed: [bug("B1543"), bug("B1600")], graphql });
  assert.equal(r.ok, false);
  assert.match(r.lines.join("\n"), /B1543.*#10/);
  assert.doesNotMatch(r.lines.join("\n"), /B1600.*(master|#)/);
});

test("the OLDER PR keeps its id: the newer PR's copy never fails it", async () => {
  const { graphql } = world({ prs: TWO });
  const r = await run({ env: env(10), changed: [bug("B1543"), "apps/a.ts"], graphql });
  assert.equal(r.ok, true, r.lines.join("\n"));
});

test("an id already on master fails, naming master", async () => {
  const { graphql } = world({ prs: [...TWO, { number: 13, changed: [added("B1542")] }] });
  const r = await run({ env: env(13), changed: [bug("B1542")], graphql });
  assert.equal(r.ok, false);
  assert.match(r.lines.join("\n"), /B1542.*master/);
});

test("editing an existing bug file (MODIFIED) never counts as taking its id", async () => {
  const { graphql } = world({ prs: TWO });
  const r = await run({ env: env(11), changed: [bug("B1542")], graphql });
  assert.equal(r.ok, true, r.lines.join("\n"));
});

test("a PR with no bug file makes NO API call; any bug-file PR makes exactly ONE GraphQL query", async () => {
  const none = world({ prs: TWO });
  const r0 = await run({
    env: env(10),
    changed: ["apps/a.ts", "docs/B9.md"],
    graphql: none.graphql,
  });
  assert.equal(r0.ok, true);
  assert.equal(none.calls.length, 0);
  const one = world({ prs: TWO });
  await run({ env: env(12), changed: [bug("B1543")], graphql: one.graphql });
  assert.equal(one.calls.length, 1);
  assert.deepEqual(one.calls[0].variables, { owner: "acme", name: "repo", number: 12 });
  assert.equal(one.calls[0].query, QUERY);
});

test("the query reads master and the open PRs oldest first, 100 at a time (no REST, no paging)", () => {
  assert.ok(QUERY.includes(`object(expression: "master:${BUGS_DIR}")`), QUERY);
  assert.match(
    QUERY,
    /pullRequests\(states: OPEN, first: 100, orderBy: \{ field: CREATED_AT, direction: ASC \}\)/,
  );
  assert.match(QUERY, /pullRequest\(number: \$number\)/);
});

test("more open PRs or files than one query returns is a loud warning, not a silent pass", async () => {
  const { graphql } = world({ prs: TWO, morePrs: true });
  const r = await run({ env: env(12), changed: [bug("B1543")], graphql });
  assert.equal(r.ok, false); // B1543 still collides with #10
  assert.ok(
    r.lines.some((l) => /^::warning/.test(l) && /100/.test(l)),
    r.lines.join("\n"),
  );
});

test("an API failure fails the check loudly (the id is unchecked)", async () => {
  const graphql = async () => {
    throw new Error("HTTP 502");
  };
  const r = await run({ env: env(12), changed: [bug("B1543")], graphql });
  assert.equal(r.ok, false);
  assert.match(r.lines.join("\n"), /HTTP 502/);
});

test("light-check.yml runs it on pull_request with the token, PR number and read access to PRs", () => {
  const yml = fs.readFileSync(
    new URL("../../.github/workflows/light-check.yml", import.meta.url),
    "utf8",
  );
  const step = yml.slice(yml.indexOf("- name: Bug ids are unique"));
  assert.ok(step.length > 0 && yml.includes("- name: Bug ids are unique"), "step exists");
  const block = step.slice(0, step.indexOf("\n\n") > 0 ? step.indexOf("\n\n") : undefined);
  assert.match(block, /if: github\.event_name == 'pull_request'/);
  assert.match(block, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(block, /PR_NUMBER: \$\{\{ github\.event\.pull_request\.number \}\}/);
  assert.match(block, /node scripts\/ci\/bug-id-collision\.mjs/);
  assert.match(yml, /^ {2}pull-requests: read$/m);
  assert.match(yml, /fetch-depth: 2/);
});

// 12-03 (train #4992): a merge-train PR carries its members' bug files, so every member it lists is an
// older open PR that "adds the same id". The train skips its own members, and only those: a listed PR whose
// line sha is its current head AND a commit this train branch carries (R-1433).
const SHA = "9ad24694bc9d33f29768ab0c42f938ce0aa999e7";
const SHA11 = "f1584b10b5921c209f0b4d08530ff7a31e59ef81";
const MOVED = "71d55881b8133c488aaac726e7d01c5ee6f3faa9";
/** Members as a PR number (its line carries SHA) or [number, sha]. */
const trainBody = (...members) =>
  [
    "CI vehicle for merge train `prod-1812`. Do not merge.",
    "",
    "Members (merge order):",
    ...members
      .map((m) => (Array.isArray(m) ? m : [m, SHA]))
      .map(([n, s]) => `- #${n} @ ${s} (tier 1)`),
    "Dropped on conflict: 11",
  ].join("\n");
/**
 * `world` plus this PR's own answer (branch, body, files, and the commit oids the branch carries), as
 * `pullRequest(number:)` returns it. `carried` defaults to [SHA]: the train carries #10's head.
 */
function trainWorld({ headRefName, body, changed, prs, master, carried = [SHA], commitCount }) {
  const w = world({ prs, master });
  const inner = w.graphql;
  w.graphql = async (query, variables) => {
    const data = await inner(query, variables);
    data.repository.pullRequest = {
      headRefName,
      body,
      commits: {
        totalCount: commitCount ?? carried.length,
        nodes: carried.map((oid) => ({ commit: { oid } })),
      },
      files: files(changed),
    };
    return data;
  };
  return w;
}
const ON_TRAIN = [
  { number: 10, changed: [added("B1543")], head: SHA },
  { number: 11, changed: [added("B1600")], head: SHA11 },
];

test("a train/ PR skips the older open PRs its body lists as members", async () => {
  const { graphql } = trainWorld({
    headRefName: "train/prod-1812",
    body: trainBody(10),
    changed: [added("B1543")],
    prs: ON_TRAIN,
  });
  const r = await run({ env: env(20), changed: [bug("B1543")], graphql });
  assert.equal(r.ok, true, r.lines.join("\n"));
  assert.match(r.lines.join("\n"), /train members skipped: #10/);
});

test("a train/ PR still fails on an older open PR that is NOT its member", async () => {
  const { graphql } = trainWorld({
    headRefName: "train/prod-1812",
    body: trainBody(10),
    changed: [added("B1543"), added("B1600")],
    prs: ON_TRAIN,
  });
  const r = await run({ env: env(20), changed: [bug("B1543"), bug("B1600")], graphql });
  assert.equal(r.ok, false);
  assert.match(r.lines.join("\n"), /B1600.*#11/);
  assert.doesNotMatch(r.lines.join("\n"), /B1543.*#10/);
});

test("a train member's id that is already on master still fails the train", async () => {
  const { graphql } = trainWorld({
    headRefName: "train/prod-1812",
    body: trainBody(10),
    changed: [added("B1542")],
    prs: [{ number: 10, changed: [added("B1542")] }],
  });
  const r = await run({ env: env(20), changed: [bug("B1542")], graphql });
  assert.equal(r.ok, false);
  assert.match(r.lines.join("\n"), /B1542.*master/);
});

test("a member list in the body of a NON-train branch skips nothing", async () => {
  const { graphql } = trainWorld({
    headRefName: "fix/b1543-thing",
    body: trainBody(10),
    changed: [added("B1543")],
    prs: ON_TRAIN,
  });
  const r = await run({ env: env(20), changed: [bug("B1543")], graphql });
  assert.equal(r.ok, false);
  assert.match(r.lines.join("\n"), /B1543.*#10/);
});

test("the one query also reads this PR's branch name and body (still one call)", () => {
  const self = QUERY.slice(QUERY.indexOf("pullRequest(number: $number)"));
  assert.match(self.slice(0, self.indexOf("files(")), /headRefName\s+body/);
});

// R-1433 (pc-7): a body line alone proves nothing. A typo'd number, a member that moved since the train was cut,
// or the stale line of a member dropped on conflict must never hide a real duplicate.
test("a listed PR whose line sha is not its current head is not skipped", async () => {
  const { graphql } = trainWorld({
    headRefName: "train/prod-1812",
    body: trainBody(10),
    changed: [added("B1543")],
    prs: [{ number: 10, changed: [added("B1543")], head: MOVED }],
  });
  const r = await run({ env: env(20), changed: [bug("B1543")], graphql });
  assert.equal(r.ok, false);
  assert.match(r.lines.join("\n"), /B1543.*#10/);
  assert.match(r.lines.join("\n"), /#10.*not its head/);
});

test("a listed PR the train branch does not carry is not skipped (pc-7's B1600 probe)", async () => {
  const { graphql } = trainWorld({
    headRefName: "train/prod-1812",
    body: trainBody(10, [11, SHA11]),
    changed: [added("B1543"), added("B1600")],
    prs: ON_TRAIN,
  });
  const r = await run({ env: env(20), changed: [bug("B1543"), bug("B1600")], graphql });
  assert.equal(r.ok, false);
  assert.match(r.lines.join("\n"), /B1600.*#11/);
  assert.doesNotMatch(r.lines.join("\n"), /B1543.*#10/);
  assert.match(r.lines.join("\n"), /#11.*not carried/);
});

test("more train commits than one page: a member outside it is not skipped, and it warns", async () => {
  const { graphql } = trainWorld({
    headRefName: "train/prod-1812",
    body: trainBody(10),
    changed: [added("B1543")],
    prs: ON_TRAIN,
    carried: [MOVED],
    commitCount: 101,
  });
  const r = await run({ env: env(20), changed: [bug("B1543")], graphql });
  assert.equal(r.ok, false);
  assert.ok(
    r.lines.some((l) => /^::warning/.test(l) && /100/.test(l)),
    r.lines.join("\n"),
  );
});

test("the one query reads each open PR's head and this PR's carried commit oids", () => {
  const open = QUERY.slice(QUERY.indexOf("pullRequests(states: OPEN"));
  assert.match(open, /number\s+headRefOid/);
  const self = QUERY.slice(QUERY.indexOf("pullRequest(number: $number)"));
  assert.match(
    self.slice(0, self.indexOf("files(")),
    /commits\(last: 100\) \{\s+totalCount\s+nodes \{\s+commit \{\s+oid/,
  );
});
