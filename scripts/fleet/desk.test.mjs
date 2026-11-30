// Planted-PR tests for merge-desk.mjs and mark.mjs. gh, clock and the fleet dir are fakes; no network.
// The fake gh keys check runs, statuses and commits by sha, so "green only on an older sha" is real.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { globMatch, isRegisterPath, marksNeeded, run } from "./merge-desk.mjs";
import { registrySource } from "../lib/registry-root.mjs";
import { mark } from "./mark.mjs";
import { acquireLock, loadConfig } from "./lib.mjs";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const T0 = Date.parse("2026-11-30T00:00:00Z");
const config = { ...loadConfig(), productPaused: false };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "desk-"));
const desc = (r, s) => `${r} | opus | sess=${s}`;
const green = (id, name, suite = 1) => ({
  id,
  name,
  status: "completed",
  conclusion: "success",
  app: { id: 15368 },
  check_suite: { id: suite },
});
const builderStatus = {
  context: "fleet/builder",
  state: "success",
  description: "sess=builder-sess-1",
};
const marks = () => [
  { context: "review/pass-1", state: "success", description: desc("R-1", "rev-aaa1") },
  { context: "review/pass-2", state: "success", description: desc("R-2", "rev-bbb2") },
];

/** A fake gh over one planted PR. The first `pr view` sees `head`; later ones see `headAfter`. */
function world(o = {}) {
  const w = {
    n: 9000,
    head: SHA,
    headAfter: undefined,
    files: [{ filename: "scripts/x.mjs" }],
    draft: false,
    mergeable: "MERGEABLE",
    behind: 0,
    bySha: {},
    ...o,
  };
  const at = (sha) =>
    (w.bySha[sha] ??= {
      runs: [green(1, "Verify"), green(2, "Parity")],
      statuses: [builderStatus, ...marks()],
      message: "chore: x\n\nBookkeeping-Follow-Up: pending",
      date: new Date(T0 - 60 * 60_000).toISOString(),
    });
  w.at = at;
  at(w.head);
  w.calls = [];
  let views = 0;
  w.gh = (args) => {
    const a = args.join(" ");
    w.calls.push(a);
    if (args[0] === "pr" && args[1] === "list") return JSON.stringify([{ number: w.n }]);
    if (args[0] === "pr" && args[1] === "view") {
      views++;
      return JSON.stringify({
        headRefOid: views > 1 && w.headAfter ? w.headAfter : w.head,
        isDraft: w.draft,
        changedFiles: w.changedFiles ?? w.files.length,
        mergeable: w.mergeable,
        state: "OPEN",
        baseRefName: "master",
      });
    }
    if (/\/pulls\/\d+\/files/.test(a))
      return w.files
        .map((f) =>
          JSON.stringify([f.filename, f.previous ?? "", f.previous ? "renamed" : "modified", 5, 1]),
        )
        .join("\n");
    if (/\/compare\//.test(a)) return JSON.stringify({ behind_by: w.behind, ahead_by: 1 });
    const ar = /actions\/runs\?head_sha=([0-9a-f]{40})/.exec(a);
    if (ar) {
      // [check_suite_id, workflow path, event] per Actions run; default: suite 1 is ci.yml.
      const s = at(ar[1]);
      return (s.workflowRuns ?? [[1, ".github/workflows/ci.yml", "pull_request"]])
        .map((r) => JSON.stringify(r))
        .join("\n");
    }
    const cs = /commits\/([0-9a-f]{40})\/check-suites/.exec(a);
    if (cs) {
      const s = at(cs[1]);
      return (s.suiteTimes ?? [s.date]).join("\n");
    }
    const m = /commits\/([0-9a-f]{40})(\/check-runs|\/status)?/.exec(a);
    if (m) {
      const s = at(m[1]);
      if (m[2] === "/check-runs")
        return JSON.stringify({ total_count: s.runsTotal ?? s.runs.length, check_runs: s.runs });
      if (m[2] === "/status")
        return JSON.stringify({
          total_count: s.statusTotal ?? s.statuses.length,
          statuses: s.statuses,
        });
      return JSON.stringify({ commit: { message: s.message, committer: { date: s.date } } });
    }
    if (args[0] === "pr" && args[1] === "merge") return "";
    throw new Error(`unexpected gh ${a}`);
  };
  return w;
}
async function desk(w, extra = {}, tier = 1, argv = ["--apply"]) {
  const dir = tmp();
  const lines = [];
  const code = await run(argv, {
    gh: w.gh,
    config: { ...config, ...extra },
    dir,
    tierOf: async () => ({ tier, reason: "test" }),
    log: { log: (s) => lines.push(s) },
    now: () => new Date(T0),
  });
  assert.equal(code, 0);
  const read = (f) =>
    fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), "utf8") : "";
  return {
    lines: lines.join("\n"),
    merged: w.calls.some((c) => c.startsWith("pr merge")),
    log: read("desk.log"),
    dry: read("desk-dry.log"),
    summary: read("merge-desk.json"),
    dir,
  };
}
/** Refused, and refused for THIS gate. */
async function refusedBy(w, gate, extra, tier) {
  const r = await desk(w, extra, tier);
  assert.ok(!r.merged, r.lines);
  assert.match(r.lines, new RegExp(`REFUSED ${gate}(:|$)`, "m"), r.lines);
  return r;
}

test("PLANTED all green: merged with --squash --match-head-commit, logged, summary written", async () => {
  const w = world();
  const r = await desk(w);
  assert.ok(r.merged, r.lines);
  assert.ok(
    w.calls.includes(`pr merge 9000 --repo ${config.repo} --squash --match-head-commit ${SHA}`),
  );
  assert.match(r.log, /"decision":"merged"/);
  assert.match(r.lines, /#9000 behind=0 ok/);
  const s = JSON.parse(r.summary);
  assert.equal(s.mode, "apply");
  assert.equal(s.merged, 1);
  assert.ok(s.at);
});
test("PLANTED pending check: refused by checks-complete", async () => {
  const w = world();
  w.at(SHA).runs[0] = { ...green(1, "Verify"), status: "in_progress", conclusion: null };
  const r = await refusedBy(w, "checks-complete");
  assert.match(r.lines, /pending: Verify/);
});
test("PLANTED pending non-review commit status: refused by checks-complete", async () => {
  const w = world();
  w.at(SHA).statuses.push({ context: "ci/other", state: "pending" });
  await refusedBy(w, "checks-complete");
});
test("PLANTED failed check: refused by checks-green", async () => {
  const w = world();
  w.at(SHA).runs[1].conclusion = "failure";
  assert.match((await refusedBy(w, "checks-green")).lines, /Parity=failure/);
});
test("PLANTED a rerun in the SAME suite that went green supersedes the failure", async () => {
  const w = world();
  w.at(SHA).runs.unshift({ ...green(0, "Verify"), conclusion: "failure" });
  assert.ok((await desk(w)).merged);
});
test("PLANTED a rerun pass in a NEW suite of the same workflow clears the old failure", async () => {
  const w = world();
  const s = w.at(SHA);
  // Old suite 1 failed Verify; the rerun landed in suite 2 (same ci.yml, same event) and passed.
  s.runs = [{ ...green(1, "Verify", 1), conclusion: "failure" }, green(2, "Parity", 1)];
  s.runs.push(green(7, "Verify", 2));
  s.workflowRuns = [
    [1, ".github/workflows/ci.yml", "pull_request"],
    [2, ".github/workflows/ci.yml", "pull_request"],
  ];
  const r = await desk(w);
  assert.ok(r.merged, r.lines);
});
test("PLANTED a rerun FAILURE in a new suite of the same workflow beats an older pass", async () => {
  const w = world();
  const s = w.at(SHA);
  s.runs.push({ ...green(7, "Verify", 2), conclusion: "failure" });
  s.workflowRuns = [
    [1, ".github/workflows/ci.yml", "pull_request"],
    [2, ".github/workflows/ci.yml", "pull_request"],
  ];
  assert.match((await refusedBy(w, "checks-green")).lines, /Verify=failure/);
});
test("PLANTED a failure in a DIFFERENT workflow with the same job name is not hidden", async () => {
  const w = world();
  const s = w.at(SHA);
  // other.yml's Verify failed (lower id); ci.yml's Verify passed later. Both must count.
  s.runs.push({ ...green(0, "Verify", 2), conclusion: "failure" });
  s.workflowRuns = [
    [1, ".github/workflows/ci.yml", "pull_request"],
    [2, ".github/workflows/other.yml", "pull_request"],
  ];
  assert.match((await refusedBy(w, "checks-green")).lines, /Verify=failure/);
});
test("PLANTED a non-Actions suite (no workflow run) keeps its own key: its failure is not hidden", async () => {
  const w = world();
  w.at(SHA).runs.push({ ...green(0, "Verify", 99), conclusion: "failure" });
  await refusedBy(w, "checks-green");
});
test("PLANTED green only on an older sha: refused on the head sha", async () => {
  const w = world({ head: OTHER });
  w.at(SHA); // the old sha is green with marks
  w.at(OTHER).runs = [];
  w.at(OTHER).statuses = [builderStatus];
  const r = await refusedBy(w, "required-checks-present");
  assert.match(r.lines, /REFUSED marks-on-this-sha: need 2/);
});
test("PLANTED missing required check on a code PR: refused by required-checks-present", async () => {
  const w = world();
  w.at(SHA).runs = [green(1, "Verify")];
  assert.match((await refusedBy(w, "required-checks-present")).lines, /missing: Parity/);
});
test("PLANTED zero check runs, even on a ciIgnored docs PR: refused by some-check-passed", async () => {
  const code = world();
  code.at(SHA).runs = [];
  await refusedBy(code, "some-check-passed");
  const docs = world({ files: [{ filename: "docs/x.md" }] });
  docs.at(SHA).runs = [];
  await refusedBy(docs, "some-check-passed", {}, 2);
});
test("PLANTED first check suite younger than minHeadAgeMinutes: refused by head-old-enough", async () => {
  const w = world();
  w.at(SHA).date = new Date(T0 - 3 * 60_000).toISOString();
  assert.match((await refusedBy(w, "head-old-enough")).lines, /3 min old \(min 10\)/);
});
test("PLANTED backdated committer date: the clock is the earliest check suite, so refused", async () => {
  const w = world();
  const s = w.at(SHA);
  s.date = new Date(T0 - 10 * 24 * 60 * 60_000).toISOString(); // committer claims 10 days ago
  s.suiteTimes = [
    new Date(T0 - 2 * 60_000).toISOString(),
    new Date(T0 - 4 * 60_000).toISOString(), // the earliest suite: 4 min ago
  ];
  assert.match((await refusedBy(w, "head-old-enough")).lines, /first check suite .* 4 min old/);
});
test("PLANTED no check suite at all on the sha: refused by head-old-enough", async () => {
  const w = world();
  w.at(SHA).suiteTimes = [];
  assert.match((await refusedBy(w, "head-old-enough")).lines, /no check suite on this sha/);
});
test("PLANTED old enough by the earliest suite even when a newer suite exists: merged", async () => {
  const w = world();
  w.at(SHA).suiteTimes = [
    new Date(T0 - 1 * 60_000).toISOString(),
    new Date(T0 - 30 * 60_000).toISOString(),
  ];
  assert.ok((await desk(w)).merged);
});
test("PLANTED docs-only PR: one mark and no trailer is enough when a check passed", async () => {
  const w = world({ files: [{ filename: ".claude/lessons/LESSONS.md" }] });
  const s = w.at(SHA);
  s.runs = [green(1, "pr-form")];
  s.statuses.pop();
  s.message = "docs: x";
  assert.ok((await desk(w, {}, 2)).merged);
});
test("PLANTED .claude/hooks change is NOT docs: two marks and the trailer", async () => {
  const w = world({ files: [{ filename: ".claude/hooks/stop.mjs" }] });
  w.at(SHA).runs = [green(1, "pr-form")];
  w.at(SHA).statuses.pop();
  await refusedBy(w, "marks-on-this-sha", {}, 2);
  const t = world({ files: [{ filename: "tools/x.mjs" }] });
  t.at(SHA).message = "chore: x";
  await refusedBy(t, "bookkeeping-trailer");
});
test("PLANTED a PR touching only the bug register is NOT docs-only: two marks and the trailer", async () => {
  const reg = registrySource().prefix;
  for (const filename of [`${reg}/status/F01.jsonl`, `${reg}/bugs/B01.md`]) {
    const w = world({ files: [{ filename }] });
    w.at(SHA).runs = [green(1, "pr-form")];
    w.at(SHA).statuses.pop();
    await refusedBy(w, "marks-on-this-sha", {}, 2);
    const t = world({ files: [{ filename }] });
    t.at(SHA).message = "docs: x";
    await refusedBy(t, "bookkeeping-trailer");
  }
});
test("isRegisterPath: the register prefix and paths under it, nothing that only shares a stem", () => {
  const reg = registrySource().prefix;
  assert.ok(isRegisterPath(`${reg}/bugs.jsonl`));
  assert.ok(isRegisterPath(reg));
  assert.ok(!isRegisterPath(`${reg}-notes/x.md`));
  assert.ok(!isRegisterPath(".claude/lessons/LESSONS.md"));
});
test("PLANTED requiredAlways applies to docs-only PRs too", async () => {
  const w = world({ files: [{ filename: "docs/x.md" }] });
  w.at(SHA).runs = [green(1, "pr-form")];
  const r = await refusedBy(w, "required-checks-present", { requiredAlways: ["light-check"] }, 2);
  assert.match(r.lines, /missing: light-check/);
});
test("PLANTED requiredWhenPresent check absent (PR opened before lane 2 merged): merged", async () => {
  assert.deepEqual(config.requiredWhenPresent, [
    "pr-form",
    "secrets-scan",
    "light-check",
    "tool-tests",
  ]);
  assert.ok((await desk(world())).merged);
});
test("PLANTED requiredWhenPresent checks present and green: merged", async () => {
  const w = world();
  w.at(SHA).runs.push(
    green(3, "pr-form"),
    green(4, "secrets-scan"),
    green(5, "light-check"),
    green(6, "tool-tests"),
  );
  assert.ok((await desk(w)).merged);
});
for (const name of ["pr-form", "secrets-scan", "light-check", "tool-tests"]) {
  test(`PLANTED ${name} present and not green (pending, failed, skipped): refused`, async () => {
    for (const [status, conclusion, gate] of [
      ["in_progress", null, "checks-complete"],
      ["completed", "failure", "checks-green"],
      ["completed", "skipped", "checks-green"],
    ]) {
      const w = world();
      w.at(SHA).runs.push({ ...green(9, name, 7), status, conclusion });
      await refusedBy(w, gate, { skipOkChecks: [...config.skipOkChecks, name] });
    }
  });
}
test("PLANTED check runs or statuses beyond the first page: refused by checks-complete", async () => {
  const w = world();
  w.at(SHA).runsTotal = 140;
  assert.match((await refusedBy(w, "checks-complete")).lines, /beyond the first page/);
  const s = world();
  s.at(SHA).statusTotal = 140;
  assert.match((await refusedBy(s, "checks-complete")).lines, /statuses beyond/);
});
test("PLANTED one mark on a risk path (tier 1): refused by marks-on-this-sha", async () => {
  const w = world();
  w.at(SHA).statuses.pop();
  assert.match((await refusedBy(w, "marks-on-this-sha")).lines, /need 2 \(tier 1/);
});
test("PLANTED one mark on a tier-2 code PR while the classifier is untrusted: refused", async () => {
  const w = world();
  w.at(SHA).statuses.pop();
  await refusedBy(w, "marks-on-this-sha", {}, 2);
  const w2 = world();
  w2.at(SHA).statuses.pop();
  assert.ok((await desk(w2, { trustedClassifier: true }, 2)).merged);
});
test("PLANTED a failure mark can never be outvoted: refused by no-failed-review", async () => {
  const w = world();
  w.at(SHA).statuses.push({ context: "review/pass-3", state: "failure", description: "x" });
  assert.match((await refusedBy(w, "no-failed-review")).lines, /review\/pass-3=failure/);
  const p = world();
  p.at(SHA).statuses[2].state = "failure";
  await refusedBy(p, "no-failed-review");
});
test("PLANTED two passes by one reviewer, or one session: refused by marks-on-this-sha", async () => {
  const w = world();
  w.at(SHA).statuses[2].description = desc("R-1", "rev-ccc3");
  assert.match((await refusedBy(w, "marks-on-this-sha")).lines, /same reviewer/);
  const w2 = world();
  w2.at(SHA).statuses[2].description = desc("R-2", "rev-aaa1");
  assert.match((await refusedBy(w2, "marks-on-this-sha")).lines, /same session/);
});
test("PLANTED a mark from the builder session: refused by marks-on-this-sha", async () => {
  const w = world();
  w.at(SHA).statuses[1].description = desc("R-1", "builder-sess-1");
  assert.match((await refusedBy(w, "marks-on-this-sha")).lines, /from the builder session/);
});
test("PLANTED no fleet/builder status: refused naming the record-builder command", async () => {
  const w = world();
  w.at(SHA).statuses.shift();
  const r = await refusedBy(w, "marks-on-this-sha");
  assert.match(r.lines, /mark\.mjs --record-builder --pr 9000 --sha a{40}/);
});
test("PLANTED prisma path with every gate green: refused by no-database-paths, no check calls", async () => {
  const w = world({ files: [{ filename: "apps/api/prisma/migrations/x/migration.sql" }] });
  await refusedBy(w, "no-database-paths");
  assert.ok(!w.calls.some((c) => c.includes("check-runs")));
  await refusedBy(
    world({ files: [{ filename: "apps/api/prisma.config.ts" }] }),
    "no-database-paths",
  );
  await refusedBy(
    world({ files: [{ filename: "apps/api/src/prisma/x.ts" }] }),
    "no-database-paths",
  );
  await refusedBy(world({ files: [{ filename: "Apps/API/Prisma/x.sql" }] }), "no-database-paths");
});
test("PLANTED rename: migration moved OUT of apps/api/prisma refuses on the database gate", async () => {
  const w = world({
    files: [
      { filename: "scripts/old.sql", previous: "apps/api/prisma/migrations/1/migration.sql" },
    ],
  });
  assert.match((await refusedBy(w, "no-database-paths")).lines, /apps\/api\/prisma\/migrations/);
});
test("PLANTED rename: a file moved out of apps/ refuses on the product pause", async () => {
  const w = world({ files: [{ filename: "scripts/moved.ts", previous: "apps/web/lib/x.ts" }] });
  await refusedBy(w, "product-not-paused", { productPaused: true });
});
test("PLANTED rename: a .claude/hooks file moved into docs/ still counts as its old path", async () => {
  const w = world({
    files: [{ filename: "docs/old-hook.md", previous: ".claude/hooks/stop.mjs" }],
  });
  w.at(SHA).statuses.pop();
  w.at(SHA).message = "docs: move";
  const r = await refusedBy(w, "marks-on-this-sha", {}, 2);
  assert.match(r.lines, /1 renamed/);
  assert.match(r.lines, /REFUSED bookkeeping-trailer/);
});
test("PLANTED rename: the tier classifier receives both paths", async () => {
  const w = world({
    files: [{ filename: "scripts/b.mjs", previous: "apps/api/src/billing/a.ts" }],
  });
  let seen;
  await run(["--apply"], {
    gh: w.gh,
    config,
    dir: tmp(),
    tierOf: async (n, gh, files) => ((seen = files), { tier: 1, reason: "x" }),
    log: { log() {} },
    now: () => new Date(T0),
  });
  assert.deepEqual(seen, [
    {
      filename: "scripts/b.mjs",
      previous: "apps/api/src/billing/a.ts",
      status: "renamed",
      additions: 5,
      deletions: 1,
    },
  ]);
});
test("PLANTED head moved between evaluation and merge: refused", async () => {
  const w = world({ headAfter: OTHER });
  const r = await desk(w);
  assert.ok(!r.merged);
  assert.match(r.lines, /REFUSE head moved/);
});
test("PLANTED never-merge PR (#4467, #4408, #4307) all green: refused by not-never-merge", async () => {
  for (const n of [4467, 4408, 4307]) await refusedBy(world({ n }), "not-never-merge");
});
test("PLANTED never-merge path (case-insensitive, old path too): refused", async () => {
  const w = world({ files: [{ filename: "scripts/x.mjs", previous: "TOOLS/ci-runner/a.mjs" }] });
  await refusedBy(w, "no-never-merge-paths", { neverMergePaths: ["tools/ci-runner/"] });
});
test("PLANTED product PR while productPaused: refused; infra PR still merges", async () => {
  await refusedBy(world({ files: [{ filename: "apps/web/x.ts" }] }), "product-not-paused", {
    productPaused: true,
  });
  await refusedBy(world({ files: [{ filename: "packages/pricing/x.ts" }] }), "product-not-paused", {
    productPaused: true,
  });
  assert.ok((await desk(world(), { productPaused: true })).merged);
});
test("PLANTED product pause compares prefixes case-insensitively, like the database prefixes", async () => {
  for (const f of ["APPS/web/x.ts", "Packages/pricing/x.ts"])
    await refusedBy(world({ files: [{ filename: f }] }), "product-not-paused", {
      productPaused: true,
    });
});
test("PLANTED productExempt: lane 2's spec passes the pause; anything else in apps/ does not", async () => {
  const ok = world({
    files: [
      { filename: "apps/control/test/ci-workflow.spec.ts" },
      { filename: ".github/workflows/ci.yml" },
    ],
  });
  assert.ok((await desk(ok, { productPaused: true })).merged);
  const bad = world({
    files: [
      { filename: "apps/control/test/ci-workflow.spec.ts" },
      { filename: "apps/control/test/other.spec.ts" },
    ],
  });
  await refusedBy(bad, "product-not-paused", { productPaused: true });
  const renamed = world({
    files: [{ filename: "apps/control/test/ci-workflow.spec.ts", previous: "apps/web/x.ts" }],
  });
  await refusedBy(renamed, "product-not-paused", { productPaused: true });
});
test("PLANTED draft: refused by not-draft", async () => {
  await refusedBy(world({ draft: true }), "not-draft");
});
test("PLANTED file count differs from changedFiles: refused by file-list-complete", async () => {
  await refusedBy(world({ changedFiles: 140 }), "file-list-complete");
});
test("PLANTED mergeable UNKNOWN or CONFLICTING: refused by mergeable", async () => {
  assert.match(
    (await refusedBy(world({ mergeable: "UNKNOWN" }), "mergeable")).lines,
    /retry next run/,
  );
  await refusedBy(world({ mergeable: "CONFLICTING" }), "mergeable");
});
test("PLANTED code PR too far behind master: refused by not-too-far-behind; behind shown", async () => {
  const r = await refusedBy(world({ behind: 21 }), "not-too-far-behind");
  assert.match(r.lines, /#9000 behind=21 /);
  assert.ok((await desk(world({ behind: 20 }))).merged);
});
test("PLANTED code PR without the trailer: refused by bookkeeping-trailer", async () => {
  const w = world();
  w.at(SHA).message = "chore: x";
  await refusedBy(w, "bookkeeping-trailer");
});
test("PLANTED classifier throws: treated as tier 1 (two marks needed)", async () => {
  const w = world();
  w.at(SHA).statuses.pop();
  const lines = [];
  await run(["--apply"], {
    gh: w.gh,
    config,
    dir: tmp(),
    tierOf: async () => {
      throw new Error("boom");
    },
    log: { log: (s) => lines.push(s) },
    now: () => new Date(T0),
  });
  assert.ok(!w.calls.some((c) => c.startsWith("pr merge")));
  assert.match(
    lines.join("\n"),
    /REFUSED marks-on-this-sha: need 2 \(tier 1: classifier error boom/,
  );
});
test("PLANTED gh error on one PR: refused and logged, desk does not crash", async () => {
  const w = world();
  const gh = w.gh;
  w.gh = (args) => {
    if (/check-runs/.test(args.join(" "))) throw new Error("HTTP 502");
    return gh(args);
  };
  const r = await desk(w);
  assert.ok(!r.merged);
  assert.match(r.log, /HTTP 502/);
});
test("dry run never merges, logs to desk-dry.log, writes the summary", async () => {
  const r = await desk(world(), {}, 1, []);
  assert.ok(!r.merged);
  assert.match(r.lines, /would merge/);
  assert.equal(r.log, "");
  assert.match(r.dry, /would-merge/);
  assert.equal(JSON.parse(r.summary).mode, "dry");
});
test("desk logs keep the last 2000 lines", async () => {
  const w = world();
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "desk-dry.log"), "x\n".repeat(2500));
  await run([], {
    gh: w.gh,
    config,
    dir,
    tierOf: async () => ({ tier: 1 }),
    log: { log() {} },
    now: () => new Date(T0),
  });
  const n = fs
    .readFileSync(path.join(dir, "desk-dry.log"), "utf8")
    .split("\n")
    .filter(Boolean).length;
  assert.equal(n, 2000);
});
test("a second desk is refused by a live lock", async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "desk.lock"), JSON.stringify({ pid: 1, nonce: "x", at: T0 }));
  const w = world();
  const lines = [];
  await run(["--apply"], {
    gh: w.gh,
    config,
    dir,
    tierOf: async () => ({ tier: 1 }),
    log: { log: (s) => lines.push(s) },
    now: () => new Date(T0),
  });
  assert.match(lines[0], /another desk/);
  assert.equal(w.calls.length, 0);
});
test("lock: release removes only our own lock; unreadable lock is live until its mtime is stale", () => {
  const dir = tmp();
  const f = path.join(dir, "desk.lock");
  const a = acquireLock(f, { now: () => Date.now() });
  assert.ok(a);
  fs.writeFileSync(f, JSON.stringify({ pid: 2, nonce: "someone-else", at: Date.now() }));
  a.release();
  assert.ok(fs.existsSync(f), "another holder's lock must survive our release");
  fs.writeFileSync(f, "garbage");
  assert.equal(acquireLock(f, { now: () => Date.now() }), null);
  const later = acquireLock(f, { now: () => Date.now() + 11 * 60_000 });
  assert.ok(later, "stale by mtime: taken over");
  later.refresh();
  assert.ok(JSON.parse(fs.readFileSync(f, "utf8")).nonce);
  later.release();
  assert.ok(!fs.existsSync(f));
});
test("globs and marksNeeded", () => {
  assert.ok(globMatch("apps/web/README.md", "**/*.md"));
  assert.ok(globMatch(".claude/hooks/stop.mjs", ".claude/**"));
  assert.ok(!globMatch("scripts/fleet/x.mjs", "docs/**"));
  const c = { ...config, trustedClassifier: true };
  assert.equal(
    marksNeeded({ tier: 2, docsOnly: false, paths: ["apps/mobile/a.ts"], config: c }),
    2,
  );
  assert.equal(marksNeeded({ tier: 2, docsOnly: false, paths: ["scripts/a.mjs"], config: c }), 1);
  assert.equal(marksNeeded({ tier: 2, docsOnly: false, paths: ["scripts/a.mjs"], config }), 2);
  assert.equal(marksNeeded({ tier: 2, docsOnly: true, paths: ["docs/a.md"], config }), 1);
  assert.equal(marksNeeded({ tier: 1, docsOnly: true, paths: ["docs/a.md"], config }), 2);
});

// mark.mjs
function markWorld({ builder = "builder-sess-1", head = SHA } = {}) {
  const calls = [];
  const gh = (args) => {
    const a = args.join(" ");
    calls.push(a);
    if (args[0] === "pr") return JSON.stringify({ headRefOid: head, state: "OPEN" });
    if (/\/status/.test(a))
      return JSON.stringify({
        statuses: builder
          ? [{ context: "fleet/builder", state: "success", description: `sess=${builder}` }]
          : [],
      });
    return "";
  };
  return { calls, gh };
}
const base = {
  pr: "9000",
  sha: SHA,
  pass: "1",
  state: "success",
  reviewer: "R-5",
  model: "opus",
  session: "rev-sess-9",
};
function tryMark(o, w, dir = tmp()) {
  const errs = [];
  const code = mark(o, { gh: w.gh, config, dir, log: { log() {}, error: (s) => errs.push(s) } });
  return { code, errs: errs.join("\n"), dir };
}
test("mark posts review/pass-N on the reviewed head sha and appends marks.jsonl", () => {
  const w = markWorld();
  const r = tryMark(base, w);
  assert.equal(r.code, 0);
  const post = w.calls.find((c) => c.includes("statuses/"));
  assert.ok(post.includes(`statuses/${SHA}`) && post.includes("context=review/pass-1"));
  assert.ok(post.includes("description=R-5 | opus | sess=rev-sess-9"));
  const rec = JSON.parse(fs.readFileSync(path.join(r.dir, "marks.jsonl"), "utf8").trim());
  assert.equal(rec.context, "review/pass-1");
  assert.equal(rec.sha, SHA);
});
test("mark --record-builder posts fleet/builder sess=<id> on the head sha", () => {
  const w = markWorld({ builder: null });
  assert.equal(
    tryMark({ pr: "9000", sha: SHA, session: "builder-sess-1", "record-builder": true }, w).code,
    0,
  );
  const post = w.calls.find((c) => c.includes("statuses/"));
  assert.ok(
    post.includes("context=fleet/builder") && post.includes("description=sess=builder-sess-1"),
  );
});
test("mark refuses: reviewer session == builder session (from the fleet/builder status)", () => {
  assert.match(tryMark(base, markWorld({ builder: "rev-sess-9" })).errs, /equals the builder/);
});
test("mark refuses: no fleet/builder status, naming the command", () => {
  const r = tryMark(base, markWorld({ builder: null }));
  assert.match(r.errs, /no fleet\/builder status .*--record-builder --pr 9000 --sha a{40}/);
});
test("mark refuses: a sha that is not the PR's current head, or no sha", () => {
  const w = markWorld({ head: OTHER });
  assert.match(tryMark(base, w).errs, /not the current head/);
  assert.match(tryMark({ ...base, sha: undefined }, markWorld()).errs, /--sha must be/);
  assert.ok(!w.calls.some((c) => c.includes("statuses/")));
});
test("mark --dry-run posts nothing", () => {
  const w = markWorld();
  assert.equal(tryMark({ ...base, "dry-run": true }, w).code, 0);
  assert.ok(!w.calls.some((c) => c.includes("statuses/")));
});
