#!/usr/bin/env node
// Self-test for scripts/fact-check.mjs. Plain node: `node scripts/fact-check.self-test.mjs`.
//
// Every case in scripts/fixtures/fact-check/cases.json is a real lead failure (LEAD-LOG line in its `log`), checked
// against the gh/git/clock truth stored beside it, so no gh, git or network is touched. Three cases also run the CLI as
// a child process to pin the exit codes.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkFacts, fixtureSources, prsFromGraphql } from "./fact-check.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "fact-check.mjs");
const FIXTURE = path.join(HERE, "fixtures", "fact-check", "cases.json");
const DATA = JSON.parse(readFileSync(FIXTURE, "utf8"));

let failures = 0;
let passed = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) passed++;
  else failures++;
  console.log(
    `${ok ? "  ok  " : "  FAIL"} ${name}${ok ? "" : `\n        got  ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`}`,
  );
};

for (const c of DATA.cases) {
  const { hits, unverified } = checkFacts(c.message, fixtureSources(DATA, c));
  check(
    `${c.id} ${c.log}`,
    hits.map((h) => [h.kind, h.token]),
    c.hits,
  );
  if (c.unverified)
    check(
      `${c.id} unverified`,
      unverified.map((u) => [u.kind, u.token]),
      c.unverified,
    );
}

// Every hit names the truth, so the lead's correction is a copy, not a search.
{
  const t1 = DATA.cases.find((c) => c.id === "T1");
  const [hit] = checkFacts(t1.message, fixtureSources(DATA, t1)).hits;
  check(
    "T1 truth names the head and the pending checks",
    /4ab859771/.test(hit?.truth) && /Verify/.test(hit?.truth),
    true,
  );
}

// W-2154: "#N@head" is the symbolic current head, written instead of a sha that goes stale; a ready claim on it is checked.
{
  const c = { now: "2026-10-28T05:05:00Z" };
  const hitsFor = (m) => checkFacts(m, fixtureSources(DATA, c)).hits.map((h) => [h.kind, h.token]);
  check("#N@head ready with no CI is a ready hit", hitsFor("Lead: #3838@head ready"), [
    ["ready", "#3838"],
  ]);
  check("#N@head ready with green CI passes", hitsFor("Lead: #3840@head ready"), []);
}

// gh exits 1 when one number does not exist but still returns the others: that answer is used (code review M1).
{
  const partial = JSON.stringify({
    data: {
      repository: {
        p3740: {
          __typename: "PullRequest",
          state: "MERGED",
          headRefOid: "a1b2c3d",
          mergeCommit: { oid: "2cc4f3e15" },
          commits: { nodes: [] },
        },
        p99999: null,
      },
    },
    errors: [{ type: "NOT_FOUND", path: ["repository", "p99999"] }],
  });
  const prs = prsFromGraphql(partial, ["3740", "99999"]);
  check("partial NOT_FOUND keeps the found PR", prs?.["3740"]?.mergeCommit, "2cc4f3e15");
  check("partial NOT_FOUND marks the missing number absent", prs && !("99999" in prs), true);
  const live = { ...fixtureSources(DATA, { now: "2026-10-28T05:05:00Z" }), prs };
  check(
    "so a missing number is a mismatch",
    checkFacts("#3740 and #99999 landed", live).hits.map((h) => h.token),
    ["#99999"],
  );
  check(
    "any other gh error is unavailable",
    prsFromGraphql(JSON.stringify({ errors: [{ type: "RATE_LIMITED" }] }), ["1"]),
    null,
  );
}

const cli = (args, input) =>
  spawnSync(process.execPath, [SCRIPT, ...args], { input, encoding: "utf8", timeout: 30_000 });
{
  const r = cli(["--fixture", FIXTURE, "--case", "T1"]);
  check("CLI T1 exits 1", r.status, 1);
  check("CLI T1 prints the bad token", /MISMATCH ready #3893/.test(r.stdout), true);
}
check("CLI T5 exits 0", cli(["--fixture", FIXTURE, "--case", "T5"]).status, 0);
check("CLI unknown flag exits 2", cli(["--nope"]).status, 2);
{
  const r = cli(["--fixture", FIXTURE, "--case", "T8", "--json"]);
  let parsed = null;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    parsed = null;
  }
  check(
    "CLI --json carries the hits",
    parsed?.hits?.map((h) => h.token),
    ["631d718de"],
  );
}

// Slot times (lead follow-up): a time cued as a schedule is exempt; a stamp that claims now is still checked.
{
  const at = (h, m) => Date.UTC(2026, 11, 5, h, m, 0);
  const src = {
    prs: {},
    branches: new Set(),
    commit: () => null,
    cloneFresh: false,
    nowMs: at(10, 0),
  };
  const hitsOf = (m) => checkFacts(m, src).hits.map((h) => h.token);
  check("slot after the time is exempt", hitsOf("the 13:00Z slot is open"), []);
  check("sitting after the time is exempt", hitsOf("the 13:00Z sitting, one PR"), []);
  check("daily after the time is exempt", hitsOf("DB sitting at 13:00Z daily"), []);
  check("daily before the time is exempt", hitsOf("runs daily at 13:00Z"), []);
  check("slot before the time is exempt", hitsOf("the next slot at 13:00Z"), []);
  check("until is still exempt", hitsOf("hold until 13:00Z"), []);
  check("by is still exempt", hitsOf("PR open by 13:00Z"), []);
  check("a now claim is still checked", hitsOf("it is 13:00Z"), ["13:00Z"]);
  check(
    "MF1 a now cue after ';' is not exempted by an earlier cue",
    hitsOf("sitting started; it is 13:40Z"),
    ["13:40Z"],
  );
  check(
    "MF1 a now cue after ',' is not exempted by an earlier cue",
    hitsOf("cron ran, now 13:40Z"),
    ["13:40Z"],
  );
  check("MF2 a header stamp is never exempted (window)", hitsOf("Lead 13:40Z window closed"), [
    "13:40Z",
  ]);
  check("MF2 a header stamp is never exempted (batch)", hitsOf("13:40Z batch pushed"), ["13:40Z"]);
  check("now 13:00Z is still checked", hitsOf("Lead 13:00Z: all green"), ["13:00Z"]);
}

// Lane-startup-lean: a hex id that is not a commit, and a branch named as one to create, are not hits.
{
  const none = {
    prs: {},
    branches: new Set(),
    commit: () => false,
    cloneFresh: true,
    nowMs: Date.now(),
  };
  const hitsOf = (m) => checkFacts(m, none).hits.map((h) => h.token);
  check("order id is not a sha", hitsOf("order 940f31e6 is open"), []);
  check("line id is not a sha", hitsOf("line 940f31e6 shows 3 boxes"), []);
  check("a cued short sha is still checked", hitsOf("pushed commit 940f31e6 to origin"), [
    "940f31e6",
  ]);
  check("uncued short sha is still checked (MF2)", hitsOf("fixed in 9486fbd"), ["9486fbd"]);
  check("open-for-review branch claim still warns (MF1)", hitsOf("feat/x-1 is open for review"), [
    "feat/x-1",
  ]);
  check("next-step branch claim still warns (MF1)", hitsOf("next: feat/x-1 is ready"), [
    "feat/x-1",
  ]);
  check("a long hex run is still checked", hitsOf("it is at 940f31e6a1"), ["940f31e6a1"]);
  check("branch to create is not a hit", hitsOf("branch chore/new-thing-1, worktree C:/wt/x"), []);
  check("new branch is not a hit", hitsOf("start new branch chore/new-thing-1 now"), []);
  check("a claimed existing branch is still a hit", hitsOf("chore/missing-thing-1 is up to date"), [
    "chore/missing-thing-1",
  ]);
}

console.log(`fact-check self-test: ${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
