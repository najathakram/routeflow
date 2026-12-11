// Planted-PR tests for merge-desk.mjs and mark.mjs. gh, clock and the fleet dir are fakes; no network.
// The fake gh keys check runs, statuses and commits by sha, so "green only on an older sha" is real.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  MERGE_RESERVE_MS,
  STATIC_AT_SHA,
  cheapRefusal,
  gatesPass,
  globMatch,
  isRegisterPath,
  isUiPath,
  marksNeeded,
  opsNoteReason,
  rotate,
  run,
  trailerExempt,
} from "./merge-desk.mjs";
import { registrySource } from "../lib/registry-root.mjs";
import { testedBase } from "./verdicts.mjs";
import { mark } from "./mark.mjs";
import { GH_TIMEOUT_MS, acquireLock, loadConfig } from "./lib.mjs";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const BASE = "d".repeat(40);
const T0 = Date.parse("2026-11-30T00:00:00Z");
// docsOnlyOnly is the tracked default (W-1955); the planted code PRs below judge the other gates, so it is off here
// and the two docs-only-desk rows turn it on.
const config = { ...loadConfig(), productPaused: false, docsOnlyOnly: false };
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

/** The `gh pr` --json fields the desk asks for (a subset of gh's real list; authorAssociation is not one). */
const GH_PR_FIELDS = [
  "number",
  "headRefOid",
  "headRefName",
  "isDraft",
  "changedFiles",
  "mergeable",
  "state",
  "baseRefName",
  "isCrossRepository",
  "mergeCommit",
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
    testedLag: 0,
    comments: [],
    jobs: [{ id: 77, name: "Parity", conclusion: "success" }],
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
    if (args[0] === "pr" && args[1] === "list")
      return JSON.stringify(w.list ?? [{ number: w.n, ...(w.row ?? {}) }]);
    // Run gates: repo visibility and the Railway statuses on master's tip.
    if (args[0] === "api" && args[1] === `repos/${config.repo}`) {
      if (w.visibilityError) throw Object.assign(new Error("x"), { stderr: w.visibilityError });
      const v = typeof w.visibility === "function" ? w.visibility() : w.visibility;
      return JSON.stringify({ visibility: v ?? "public" });
    }
    if (/commits\/master\/status/.test(a)) {
      w.onDeployRead?.();
      if (w.deployError) throw Object.assign(new Error("x"), { stderr: w.deployError });
      return JSON.stringify({
        sha: "e".repeat(40),
        statuses:
          w.deploy ?? config.deployStatusContexts.map((context) => ({ context, state: "success" })),
      });
    }
    // gh rejects a --json field it does not have ("Unknown JSON field"); mirror its list for the fields the desk uses.
    if (args[0] === "pr" && args.includes("--json")) {
      const known = new Set(GH_PR_FIELDS);
      const bad = args[args.indexOf("--json") + 1].split(",").filter((f) => !known.has(f));
      if (bad.length)
        throw Object.assign(new Error("x"), { stderr: `Unknown JSON field: "${bad[0]}"` });
    }
    // the PR author's role: the REST field, since `gh pr view` has no authorAssociation
    if (args[0] === "api" && /^repos\/[^/]+\/[^/]+\/pulls\/\d+$/.test(args[1]) && args[2] === "-q")
      return `${w.author ?? "OWNER"}\n`;
    if (args[0] === "pr" && args[1] === "view") {
      views++;
      return JSON.stringify({
        headRefOid: views > 1 && w.headAfter ? w.headAfter : w.head,
        isDraft: w.draft,
        changedFiles: w.changedFiles ?? w.files.length,
        mergeable: w.mergeable,
        state: w.mergedNow ? "MERGED" : "OPEN",
        mergeCommit: w.mergedNow ? { oid: "c".repeat(40) } : null,
        baseRefName: "master",
        isCrossRepository: w.fork ?? false,
      });
    }
    if (/\/pulls\/\d+\/files/.test(a))
      return w.files
        .map((f) =>
          JSON.stringify([
            f.filename,
            f.previous ?? "",
            f.previous ? "renamed" : "modified",
            f.additions ?? 5,
            f.deletions ?? 1,
          ]),
        )
        .join("\n");
    // compare/master...<head> = branch lag; compare/<tested base>...master = how far master moved on since.
    if (/\/compare\/master\.\.\./.test(a))
      return JSON.stringify({ behind_by: w.behind, ahead_by: 1 });
    if (/\/compare\/[0-9a-f]{40}\.\.\.master/.test(a))
      return JSON.stringify({
        ...(w.testedLag === 0
          ? { status: "identical", ahead_by: 0 }
          : w.testedLag === "diverged"
            ? { status: "diverged", ahead_by: 3 }
            : { status: "ahead", ahead_by: w.testedLag }),
        // the files changed since the tested base (overlap.mjs); absent = unknown, which fails closed
        ...(w.delta
          ? { files: w.delta.map((filename) => ({ filename, status: "modified" })) }
          : {}),
      });
    if (/issues\/\d+\/comments/.test(a))
      return w.comments
        .map((c, i) =>
          JSON.stringify([i + 1, c.at ?? "2026-11-30T00:00:00Z", c.assoc ?? "OWNER", c.body]),
        )
        .join("\n");
    if (/actions\/runs\/\d+\/jobs/.test(a)) return JSON.stringify({ jobs: w.jobs });
    if (/actions\/jobs\/\d+\/logs/.test(a))
      return w.jobLog ?? `HEAD is now at 1234567 Merge ${w.head} into ${BASE}\n`;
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
    // compare/<tested base>...<a desk merge commit>: "ahead" = that merge landed after the tested base.
    if (/\/compare\/[0-9a-f]{40}\.\.\.[0-9a-f]{40}/.test(a))
      return JSON.stringify({ status: w.mergeAfterBase ?? "ahead", ahead_by: 1 });
    if (args[0] === "pr" && (args[1] === "close" || args[1] === "reopen")) {
      if (args[1] === "reopen" && w.reopenError)
        throw Object.assign(new Error("x"), { stderr: w.reopenError });
      return "";
    }
    if (args[0] === "pr" && args[1] === "merge") {
      if (w.mergeError) throw Object.assign(new Error("merge refused"), { stderr: w.mergeError });
      w.mergedNow = !w.mergeNoop;
      return "";
    }
    throw new Error(`unexpected gh ${a}`);
  };
  return w;
}
/** A temp fleet dir with the desk's opt-in switch file. */
function onDir() {
  const d = tmp();
  fs.writeFileSync(path.join(d, "desk-apply.on"), "");
  return d;
}
async function desk(w, extra = {}, tier = 1, argv = ["--apply"], dir = tmp(), opts = {}) {
  const lines = [];
  const notes = [];
  // The machine-local opt-in switch: on by default here; a test turns it off with { switchOn: false }.
  if (opts.switchOn !== false) fs.writeFileSync(path.join(dir, "desk-apply.on"), "");
  const code = await run(argv, {
    opsNote: (t) => (opts.onNote?.(t, dir), notes.push(t)),
    gh: w.gh,
    config: { ...config, ...extra },
    dir,
    tierOf: async () => ({ tier, reason: "test" }),
    log: { log: (s) => lines.push(s) },
    now: opts.now ?? (() => new Date(T0)),
    machine: "pc",
    // W-1956: the docs check runs git and node; the desk tests plant its verdict (docs-check.test.mjs judges it)
    docsCheck: opts.docsCheck ?? (async () => ({ ok: true, reasons: [] })),
    // file text at the PR head / on master for the overlap import scan; none = every file reads empty
    overlapSources: opts.sources ?? { readPr: () => "", readMaster: () => "", commits: () => [] },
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
    state: read("desk-state.json"),
    notes,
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
test("PLANTED a PR touching only the bug register is NOT docs-only: two marks, but no trailer (no code)", async () => {
  const reg = registrySource().prefix;
  for (const filename of [`${reg}/status/F01.jsonl`, `${reg}/bugs/B01.md`, `${reg}/bugs.jsonl`]) {
    const w = world({ files: [{ filename }] });
    w.at(SHA).runs = [green(1, "pr-form")];
    w.at(SHA).statuses.pop();
    await refusedBy(w, "marks-on-this-sha", {}, 2);
    // two marks, no trailer on the head: a bug filing owes no code follow-up, so the desk merges it
    const t = world({ files: [{ filename }] });
    t.at(SHA).message = "docs: file bug";
    const r = await desk(t, {}, 2);
    assert.ok(r.merged, r.lines);
    assert.doesNotMatch(r.lines, /bookkeeping-trailer/);
  }
});
test("PLANTED register path with CODE (an executable file, or any code beside it) still needs the trailer", async () => {
  const reg = registrySource().prefix;
  for (const files of [
    [{ filename: `${reg}/tools/check.mjs` }],
    [{ filename: `${reg}/bugs/B01.md` }, { filename: "tools/x.mjs" }],
  ]) {
    const t = world({ files });
    t.at(SHA).message = "docs: x";
    await refusedBy(t, "bookkeeping-trailer", {}, 2);
  }
});
test("trailerExempt: docs-only, or no code by docs-only.mjs; code, mixed and empty lists need the trailer", () => {
  const reg = registrySource().prefix;
  assert.ok(trailerExempt([`${reg}/bugs/B01.md`, `${reg}/status/F01.jsonl`], config));
  assert.ok(trailerExempt([".claude/lessons/LESSONS.md"], config));
  assert.ok(
    trailerExempt([".claude/lessons/tool.mjs"], config),
    "docs glob keeps its old exemption",
  );
  assert.ok(!trailerExempt([`${reg}/bugs/B01.md`, "apps/api/src/a.ts"], config));
  assert.ok(!trailerExempt([`${reg}/x.mjs`], config));
  assert.ok(!trailerExempt([], config));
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
    opsNote: () => {},
    gh: w.gh,
    config,
    dir: onDir(),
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
test("PLANTED PR ci.yml skips, too far behind master: refused by not-too-far-behind; behind shown", async () => {
  const hooks = { files: [{ filename: ".claude/hooks/x.mjs" }] };
  const r = await refusedBy(world({ ...hooks, behind: 21 }), "not-too-far-behind");
  assert.match(r.lines, /#9000 behind=21 /);
  assert.ok((await desk(world({ ...hooks, behind: 20 }))).merged);
});
test("PLANTED code PR: a lagging BRANCH is fine when the base its CI tested is fresh (gated-merge.sh rule)", async () => {
  const r = await desk(world({ behind: 60, testedLag: 20 }));
  assert.ok(r.merged, r.lines);
  assert.doesNotMatch(r.lines, /not-too-far-behind/);
});
const ON = { overlapRuleOn: true }; // the wider window is off in the shipped config until D0 and the F3 replay
// Overlap-aware staleness (lead, 2026-12-02): 21..60 behind is fresh when nothing changed since the tested base is in
// the PR's files or their radius; migrations, prisma schema and packages/pricing stay at 20.
test("PLANTED 43 behind with no overlap: merged (tested-base-fresh passes)", async () => {
  const w = world({
    testedLag: 43,
    files: [{ filename: "apps/web/lib/list-shell.ts" }],
    delta: ["apps/api/src/orders/orders.service.ts", "docs/runbooks/x.md"],
  });
  const r = await desk(w, ON);
  assert.ok(r.merged, r.lines);
  assert.match(r.log, /"testedLag":43/);
});
test("PLANTED 43 behind touching the same service: refused, the overlap list is printed", async () => {
  const w = world({
    testedLag: 43,
    files: [{ filename: "apps/api/src/orders/orders.service.ts" }],
    delta: ["apps/api/src/orders/order-items.service.ts"],
  });
  const r = await refusedBy(w, "tested-base-fresh", ON);
  assert.match(
    r.lines,
    /overlap since the tested base: apps\/api\/src\/orders\/order-items\.service\.ts/,
  );
  assert.match(r.lines, /same module apps\/api\/src\/orders/);
});
test("PLANTED 43 behind, the PR imports a file master changed: refused by the import scan", async () => {
  const w = world({
    testedLag: 43,
    files: [{ filename: "apps/api/src/orders/orders.service.ts" }],
    delta: ["apps/api/src/common/db-locks.ts"],
  });
  const sources = {
    readPr: (p) =>
      p.endsWith("orders.service.ts") ? `import { l } from "../common/db-locks";` : "",
    readMaster: () => "",
    commits: () => [],
  };
  const r = await desk(w, ON, 1, ["--apply"], tmp(), { sources });
  assert.ok(!r.merged);
  assert.match(
    r.lines,
    /db-locks\.ts <- apps\/api\/src\/orders\/orders\.service\.ts \(PR file imports it\)/,
  );
});
test("PLANTED a migration PR 25 behind: refused (migrations never take the wider limit)", async () => {
  // the desk's own no-database-paths gate also refuses a migration; staleVerdict must refuse on its own too
  const w = world({
    testedLag: 25,
    files: [{ filename: "apps/api/prisma/migrations/20261202_x/migration.sql" }],
    delta: ["apps/web/components/a.tsx"],
  });
  const r = await desk(w, { ...ON, dbPrefixes: [] });
  assert.ok(!r.merged);
  assert.match(
    r.lines,
    /REFUSED tested-base-fresh: .*migrations, prisma schema or packages\/pricing/,
  );
});
test("PLANTED 61 behind with no overlap, and 43 behind with the delta cut at 300 files: refused", async () => {
  const files = [{ filename: "apps/web/lib/list-shell.ts" }];
  await refusedBy(world({ testedLag: 61, files, delta: ["docs/x.md"] }), "tested-base-fresh", ON);
  const big = Array.from({ length: 300 }, (_, i) => `docs/f${i}.md`);
  const r = await refusedBy(world({ testedLag: 43, files, delta: big }), "tested-base-fresh", ON);
  assert.match(r.lines, /cut at 300/);
});
test("PLANTED a train merge that shares a file still refuses a 43-behind PR with no static overlap", async () => {
  const w = world({
    testedLag: 43,
    files: [{ filename: "scripts/x.mjs" }],
    delta: ["docs/x.md"],
  });
  const d = tmp();
  fs.writeFileSync(
    path.join(d, "desk-state.json"),
    JSON.stringify({
      recentMerges: [
        {
          pr: 1,
          mergeCommit: "f".repeat(40),
          files: ["scripts/x.mjs"],
          at: new Date(T0).toISOString(),
        },
      ],
    }),
  );
  const r = await desk(w, ON, 1, ["--apply"], d);
  assert.ok(!r.merged);
  assert.match(r.lines, /REFUSED no-overlap-since-test/);
});

// Hygiene panel F3 (a) and (b): the 60 rule needs symmetric strictness and a desk-only history since the tested base.
test("PLANTED F3a: delta sales.prisma, PR at orders/x.ts 45 behind: refused", async () => {
  const w = world({
    testedLag: 45,
    files: [{ filename: "apps/api/src/orders/x.ts" }],
    delta: ["apps/api/prisma/schema/sales.prisma"],
  });
  const r = await refusedBy(w, "tested-base-fresh", ON);
  assert.match(
    r.lines,
    /strict: apps\/api\/prisma\/schema\/sales\.prisma changed since the tested base/,
  );
});
test("PLANTED F3b: a non-desk merge since the tested base: the 20 rule", async () => {
  const w = world({
    testedLag: 45,
    files: [{ filename: "apps/web/lib/list-shell.ts" }],
    delta: ["docs/x.md"],
  });
  const hand = { sha: "9".repeat(40), subject: "docs(code-map): auto-refresh (#4818)" };
  const r = await desk(w, ON, 1, ["--apply"], tmp(), {
    sources: { readPr: () => "", readMaster: () => "", commits: () => [hand] },
  });
  assert.ok(!r.merged);
  assert.match(
    r.lines,
    /REFUSED tested-base-fresh: .*1 commit\(s\) since the tested base are not a desk merge \(9999999 docs\(code-map\)/,
  );
});
test("PLANTED R-903: master fetch fails (no delta, no commit list), 45 behind, a tiny API delta: refused", async () => {
  const w = world({
    testedLag: 45,
    files: [{ filename: "apps/web/lib/list-shell.ts" }],
    delta: ["docs/readme.md"],
  });
  const r = await desk(w, ON, 1, ["--apply"], tmp(), {
    sources: { readPr: () => "", readMaster: () => null, commits: () => null, delta: () => null },
  });
  assert.ok(!r.merged, r.lines);
  assert.match(r.lines, /REFUSED tested-base-fresh: .*(unknown|cut at 300)/);
});
test("F3b: commits the desk merged itself (desk-state recentMerges) do not count as non-desk", async () => {
  const w = world({
    testedLag: 45,
    files: [{ filename: "apps/web/lib/list-shell.ts" }],
    delta: ["docs/x.md"],
  });
  const d = tmp();
  const mine = "9".repeat(40);
  fs.writeFileSync(
    path.join(d, "desk-state.json"),
    JSON.stringify({
      recentMerges: [
        { pr: 7, mergeCommit: mine, files: ["docs/x.md"], at: new Date(T0).toISOString() },
      ],
    }),
  );
  const r = await desk(w, ON, 1, ["--apply"], d, {
    sources: {
      readPr: () => "",
      readMaster: () => "",
      commits: () => [{ sha: mine, subject: "x (#7)" }],
    },
  });
  assert.ok(r.merged, r.lines);
});
test("the shipped config has the overlap rule on: 43 behind with no overlap merges, a same-service overlap and 61 behind refuse", async () => {
  assert.equal(
    config.overlapRuleOn,
    true,
    "flipped in its own diff, after D0 (#4831) was on master",
  );
  const w = world({
    testedLag: 43,
    files: [{ filename: "apps/web/lib/list-shell.ts" }],
    delta: ["docs/x.md"],
  });
  const r = await desk(w);
  assert.ok(r.merged, r.lines);
  // the same service changed since the tested base: the shipped rule names the overlap and refuses
  const same = await refusedBy(
    world({
      testedLag: 43,
      files: [{ filename: "apps/api/src/orders/orders.service.ts" }],
      delta: ["apps/api/src/orders/order-items.service.ts"],
    }),
    "tested-base-fresh",
  );
  assert.match(same.lines, /same module/);
  await refusedBy(
    world({
      testedLag: 61,
      files: [{ filename: "apps/web/lib/list-shell.ts" }],
      delta: ["docs/x.md"],
    }),
    "tested-base-fresh",
  );
});
test("with the switch off the desk never builds git sources for a PR more than 20 behind; with it on it does", async () => {
  const calls = [];
  const sources = {
    readPr: () => "",
    readMaster: () => "",
    commits: () => (calls.push("commits"), []),
    delta: () => (calls.push("delta"), []),
  };
  const mk = () =>
    world({
      testedLag: 43,
      files: [{ filename: "apps/web/lib/list-shell.ts" }],
      delta: ["docs/x.md"],
    });
  const off = await desk(mk(), { overlapRuleOn: false }, 1, ["--apply"], tmp(), { sources });
  assert.ok(!off.merged);
  assert.deepEqual(calls, [], "the switch is off: no git read, no REST read");
  const on = await desk(mk(), ON, 1, ["--apply"], tmp(), { sources });
  assert.ok(on.merged, on.lines);
  assert.deepEqual(calls.sort(), ["commits", "delta"]);
});
test("PLANTED code PR whose CI tested a base > maxBehindBy, diverged, or unknown: refused by tested-base-fresh", async () => {
  assert.match(
    (await refusedBy(world({ testedLag: 21 }), "tested-base-fresh", { overlapRuleOn: false }))
      .lines,
    /21 behind master \(max 20\); needs a fresh Verify \(close\+reopen\)/,
  );
  await refusedBy(world({ testedLag: "diverged" }), "tested-base-fresh");
  assert.match(
    (await refusedBy(world({ jobLog: "no merge line here" }), "tested-base-fresh")).lines,
    /tested base unknown/,
  );
  assert.match(
    (
      await refusedBy(
        world({ jobs: [{ id: 1, name: "Parity", conclusion: "failure" }] }),
        "tested-base-fresh",
      )
    ).lines,
    /no successful job/,
  );
  // The Merge line must name THIS head: a log for another sha does not count.
  await refusedBy(world({ jobLog: `Merge ${OTHER} into ${BASE}` }), "tested-base-fresh");
});
test("PLANTED tested base is read only when every other gate passed (one job log per mergeable PR)", async () => {
  const w = world({ mergeable: "CONFLICTING" });
  await refusedBy(w, "mergeable");
  assert.ok(!w.calls.some((c) => /actions\/jobs\/\d+\/logs/.test(c)));
});

const verdict = (r, seat, v = "PASS", sha = SHA, n = 9000) =>
  `VERDICT ${r} · ${seat} · #${n} at ${sha} · ${v}\n\nbody`;
const noMarks = () => [builderStatus];
test("PLANTED two canonical VERDICT comments (distinct R and seat) on the head sha: merged without marks", async () => {
  const w = world({
    comments: [{ body: verdict("R-1", "pc-7") }, { body: verdict("R-2 (delta re-read)", "mac-2") }],
  });
  w.at(SHA).statuses = noMarks();
  const r = await desk(w);
  assert.ok(r.merged, r.lines);
});
test("PLANTED VERDICT comments that must NOT count: refused by marks-on-this-sha", async () => {
  const cases = [
    [verdict("R-1", "pc-7"), verdict("R-2", "pc-7")], // same seat
    [verdict("R-1", "pc-7"), verdict("R-1", "mac-2")], // same reviewer id
    [verdict("R-1", "pc-7"), verdict("R-2", "mac-2", "PASS", OTHER)], // another sha
    [verdict("R-1", "pc-7"), verdict("R-2", "mac-2", "PASS", SHA, 9001)], // another PR
    [verdict("R-1", "pc-7"), `VERDICT R-2 · mac-2 · #9000 at ${SHA.slice(0, 10)} · PASS`], // short sha
    [verdict("R-1", "pc-7"), `R-2 PASS #9000 at ${SHA}`], // not the canonical line
    [verdict("R-1", "pc-7"), `note first\n${verdict("R-2", "mac-2")}`], // not the first line
  ];
  for (const bodies of cases) {
    const w = world({ comments: bodies.map((body) => ({ body })) });
    w.at(SHA).statuses = noMarks();
    await refusedBy(w, "marks-on-this-sha");
  }
});
test("PLANTED a VERDICT by a non-member (public window) never counts", async () => {
  const w = world({
    comments: [{ body: verdict("R-1", "pc-7") }, { body: verdict("R-2", "mac-2"), assoc: "NONE" }],
  });
  w.at(SHA).statuses = noMarks();
  await refusedBy(w, "marks-on-this-sha");
});
test("PLANTED a FAIL VERDICT on the head sha refuses even with two PASSes; a FAIL on an older sha does not", async () => {
  const pass2 = [{ body: verdict("R-1", "pc-7") }, { body: verdict("R-2", "mac-2") }];
  const w = world({ comments: [...pass2, { body: verdict("R-3", "mac-3", "FAIL") }] });
  w.at(SHA).statuses = noMarks();
  assert.match((await refusedBy(w, "no-failed-review")).lines, /R-3 \(mac-3\) FAIL/);
  const old = world({ comments: [{ body: verdict("R-3", "mac-3", "FAIL", OTHER) }, ...pass2] });
  old.at(SHA).statuses = noMarks();
  assert.ok((await desk(old)).merged);
});
test("PLANTED one VERDICT is enough for a docs-only PR, never for tier 1 code", async () => {
  const docs = world({
    files: [{ filename: "docs/x.md" }],
    comments: [{ body: verdict("R-1", "pc-7") }],
  });
  docs.at(SHA).statuses = noMarks();
  assert.ok((await desk(docs, {}, 2)).merged);
  const code = world({ comments: [{ body: verdict("R-1", "pc-7") }] });
  code.at(SHA).statuses = noMarks();
  await refusedBy(code, "marks-on-this-sha");
});
test("PLANTED never-merge is hard-coded: an emptied config list still refuses #4467, #4307, #4408", async () => {
  for (const n of [4467, 4307, 4408])
    await refusedBy(world({ n }), "not-never-merge", { neverMerge: [] });
});
test("Ops: a merge is noted; a skip is noted once per (sha, refusing gates); dry run notes nothing", async () => {
  const ok = await desk(world());
  assert.match(
    ok.notes.join("\n"),
    /desk MERGED #9000 \(squash\) head aaaaaaaaaa -> master cccccccccc/,
  );
  const dir = tmp();
  const a = await desk(world({ mergeable: "CONFLICTING" }), {}, 1, ["--apply"], dir);
  assert.equal(a.notes.length, 1);
  assert.match(a.notes[0], /desk SKIP #9000 at aaaaaaaaaa: mergeable: CONFLICTING/);
  const b = await desk(world({ mergeable: "CONFLICTING" }), {}, 1, ["--apply"], dir);
  assert.equal(b.notes.length, 0, "same reason, no second note");
  const c = await desk(world({ draft: true, mergeable: "CONFLICTING" }), {}, 1, ["--apply"], dir);
  assert.equal(c.notes.length, 1, "reason changed, noted again");
  assert.equal((await desk(world({ mergeable: "CONFLICTING" }), {}, 1, [])).notes.length, 0);
});
test("PLANTED merge command fails: alert to Ops, PR held at that sha, no retry next run", async () => {
  const dir = tmp();
  const r = await desk(
    world({ mergeError: "GraphQL: Base branch was modified" }),
    {},
    1,
    ["--apply"],
    dir,
  );
  assert.match(
    r.notes.join("\n"),
    /DESK ALERT #9000 at aaaaaaaaaa: gh pr merge failed: GraphQL: Base branch/,
  );
  assert.deepEqual(JSON.parse(r.state).holds, { 9000: SHA });
  const again = world();
  await desk(again, {}, 1, ["--apply"], dir);
  assert.ok(!again.calls.some((c) => c.startsWith("pr merge")), "held: no second attempt");
  // A new head lifts the hold (the builder pushed; every gate is re-proven on the new sha).
  const moved = world({ head: OTHER });
  assert.ok((await desk(moved, {}, 1, ["--apply"], dir)).merged);
});
test("PLANTED merge ran but the PR is not MERGED: alert and hold", async () => {
  const r = await desk(world({ mergeNoop: true }));
  assert.match(r.notes.join("\n"), /DESK ALERT #9000 .*merge ran but the PR is OPEN/);
  assert.equal(JSON.parse(r.summary).merged, 0);
});
test("one merge per run by default: the second green PR waits for the next run", async () => {
  // Two PRs (the fake serves the same green PR for any number); duplicates in `pr list` collapse to one.
  const w = world({ list: [{ number: 9000 }, { number: 9001 }] });
  const r = await desk(w);
  assert.equal(w.calls.filter((c) => c.startsWith("pr merge")).length, 1);
  assert.match(r.lines, /1 merge\(s\) this run/);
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
    opsNote: () => {},
    gh: w.gh,
    config,
    dir: onDir(),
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
    opsNote: () => {},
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
  const dir = onDir();
  fs.writeFileSync(path.join(dir, "desk.lock"), JSON.stringify({ pid: 1, nonce: "x", at: T0 }));
  const w = world();
  const lines = [];
  await run(["--apply"], {
    opsNote: () => {},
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

const seedState = (dir, st) =>
  fs.writeFileSync(path.join(dir, "desk-state.json"), JSON.stringify(st));
const NL = String.fromCharCode(10);
test("B2: a PR held back ONLY by a stale test gets close+reopen (never a rerun), once per sha per hour", async () => {
  const dir = tmp();
  const w = world({ testedLag: 25 });
  const r = await desk(w, {}, 1, ["--apply"], dir);
  assert.ok(!r.merged);
  assert.deepEqual(
    w.calls
      .filter((c) => /^pr (close|reopen)/.test(c))
      .map((c) => c.split(" ").slice(0, 3).join(" ")),
    ["pr close 9000", "pr reopen 9000"],
  );
  assert.ok(!w.calls.some((c) => /rerun/.test(c)));
  assert.match(r.notes.join(NL), /desk CLOSE\+REOPEN #9000 at aaaaaaaaaa for a fresh Verify/);
  assert.equal(JSON.parse(r.state).reopens[9000].sha, SHA);
  const again = world({ testedLag: 25 });
  const r2 = await desk(again, {}, 1, ["--apply"], dir);
  assert.ok(!again.calls.some((c) => c.startsWith("pr close")), "no second close within the hour");
  assert.match(r2.lines, /fresh Verify already asked/);
});
test("B2: no close+reopen when any other gate also refuses, when the base is unknown, or in a dry run", async () => {
  const marks = world({ testedLag: 25 });
  marks.at(SHA).statuses.pop();
  await desk(marks);
  const unknown = world({ jobLog: "nothing" });
  await desk(unknown);
  const dry = world({ testedLag: 25 });
  await desk(dry, {}, 1, []);
  for (const w of [marks, unknown, dry]) assert.ok(!w.calls.some((c) => c.startsWith("pr close")));
});
test("B2: reopen fails after close: DESK ALERT says the PR was left closed", async () => {
  const r = await desk(world({ testedLag: 25, reopenError: "HTTP 502" }));
  assert.match(
    r.notes.join(NL),
    /DESK ALERT #9000 .*PR LEFT CLOSED: reopen after close failed: HTTP 502/,
  );
});
test("B2 train: a desk merge after the tested base that shares a file makes the test stale", async () => {
  const dir = tmp();
  const m = {
    pr: 8999,
    files: ["scripts/x.mjs"],
    mergeCommit: "e".repeat(40),
    at: "2026-11-30T00:00:00Z",
  };
  seedState(dir, { recentMerges: [m] });
  const w = world({ testedLag: 3 });
  const r = await desk(w, {}, 1, ["--apply"], dir);
  assert.ok(!r.merged);
  assert.match(
    r.lines,
    /REFUSED no-overlap-since-test: #8999 merged after the tested base and shares files/,
  );
  assert.ok(
    w.calls.some((c) => c.startsWith("pr close 9000")),
    "stale-only: fresh Verify asked",
  );
  // The same merge already inside the tested base, or no shared file: merged.
  const d2 = tmp();
  seedState(d2, { recentMerges: [m] });
  assert.ok(
    (await desk(world({ testedLag: 3, mergeAfterBase: "behind" }), {}, 1, ["--apply"], d2)).merged,
  );
  const d3 = tmp();
  seedState(d3, { recentMerges: [{ ...m, files: ["docs/other.md"] }] });
  assert.ok((await desk(world({ testedLag: 3 }), {}, 1, ["--apply"], d3)).merged);
});
test("B2 train: a merge is recorded with its files for the next PR's overlap check", async () => {
  const r = await desk(world());
  const st = JSON.parse(r.state);
  assert.deepEqual(
    st.recentMerges.map((m) => [m.pr, m.files, m.mergeCommit]),
    [[9000, ["scripts/x.mjs"], "c".repeat(40)]],
  );
});

// Hygiene program B2: a confirmed squash queues the PR's branch for the folder prune (janitor --from-queue).
test("tree-prune: a confirmed squash queues the PR's branch with machine, pr, heads and merge commit", async () => {
  const w = world({ row: { headRefName: "feat/x-9000" } });
  const r = await desk(w);
  assert.ok(r.merged, r.lines);
  assert.ok(
    w.calls.some((c) => /pr list/.test(c) && /headRefName/.test(c)),
    "the open-PR list must ask for headRefName",
  );
  const q = fs
    .readFileSync(path.join(r.dir, "prune-queue.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.equal(q.length, 1);
  assert.deepEqual(
    [q[0].machine, q[0].pr, q[0].headRef, q[0].headSha, q[0].mergeCommit],
    ["pc", 9000, "feat/x-9000", SHA, "c".repeat(40)],
  );
  assert.ok(fs.existsSync(path.join(r.dir, "prune-queue.start")), "the 24 h clock starts");
});
test("tree-prune: a refused PR and a dry run queue nothing", async () => {
  const refused = await desk(world({ row: { headRefName: "feat/x" }, draft: true }));
  assert.ok(!refused.merged);
  assert.equal(fs.existsSync(path.join(refused.dir, "prune-queue.jsonl")), false);
  const dry = await desk(world({ row: { headRefName: "feat/x" } }), {}, 1, []);
  assert.equal(fs.existsSync(path.join(dry.dir, "prune-queue.jsonl")), false);
});
test("tree-prune: a PR row with no branch name queues nothing and the merge still stands", async () => {
  const r = await desk(world());
  assert.ok(r.merged, r.lines);
  assert.equal(fs.existsSync(path.join(r.dir, "prune-queue.jsonl")), false);
  assert.equal(JSON.parse(r.state).recentMerges.length, 1);
});
test("tree-prune: a queue that cannot be written never blocks or unrecords the merge", async () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, "prune-queue.jsonl")); // a directory where the file should be: append fails
  const r = await desk(world({ row: { headRefName: "feat/x" } }), {}, 1, ["--apply"], dir);
  assert.ok(r.merged, r.lines);
  assert.equal(
    JSON.parse(r.state).recentMerges.length,
    1,
    "the merge is saved before the queue write",
  );
  assert.match(r.lines, /prune queue/i, "the failure is said, not hidden");
});
// Builder ≠ reader, machine-checked: a VERDICT line may end "· sess=<id>" (review-queue.mjs verdict-line adds it).
const vs = (r, seat, sess) =>
  `VERDICT ${r} · ${seat} · #9000 at ${SHA} · PASS · sess=${sess}\n\nbody`;
test("PLANTED a VERDICT carrying the builder's session never counts", async () => {
  const w = world({
    comments: [
      { body: vs("R-1", "pc-7", "rev-aaa1") },
      { body: vs("R-2", "mac-2", "builder-sess-1") },
    ],
  });
  w.at(SHA).statuses = noMarks();
  assert.match(
    (await refusedBy(w, "marks-on-this-sha")).lines,
    /R-2\/mac-2 is the builder session/,
  );
  const ok = world({
    comments: [{ body: vs("R-1", "pc-7", "rev-aaa1") }, { body: vs("R-2", "mac-2", "rev-bbb2") }],
  });
  ok.at(SHA).statuses = noMarks();
  assert.ok((await desk(ok)).merged);
});
test("PLANTED requireVerdictSession: a VERDICT without sess, or with no builder record, never counts", async () => {
  const bare = world({
    comments: [{ body: vs("R-1", "pc-7", "rev-aaa1") }, { body: verdict("R-2", "mac-2") }],
  });
  bare.at(SHA).statuses = noMarks();
  assert.match(
    (await refusedBy(bare, "marks-on-this-sha", { requireVerdictSession: true })).lines,
    /R-2\/mac-2 has no sess=/,
  );
  const noBuilder = world({
    comments: [{ body: vs("R-1", "pc-7", "rev-aaa1") }, { body: vs("R-2", "mac-2", "rev-bbb2") }],
  });
  noBuilder.at(SHA).statuses = [];
  assert.match(
    (await refusedBy(noBuilder, "marks-on-this-sha", { requireVerdictSession: true })).lines,
    /no fleet\/builder status/,
  );
  const both = world({
    comments: [{ body: vs("R-1", "pc-7", "rev-aaa1") }, { body: vs("R-2", "mac-2", "rev-bbb2") }],
  });
  both.at(SHA).statuses = noMarks();
  assert.ok((await desk(both, { requireVerdictSession: true })).merged);
});

// ── Read fixes R-645 / R-646 ─────────────────────────────────────────────────
test("PLANTED kill switch: --apply without ~/.routeflow/fleet/desk-apply.on makes no gh call and no merge", async () => {
  const w = world();
  const r = await desk(w, {}, 1, ["--apply"], tmp(), { switchOn: false });
  assert.equal(w.calls.length, 0, w.calls.join(", "));
  assert.match(r.lines, /desk-apply\.on/);
  const on = world();
  assert.ok((await desk(on)).merged, "file present: today's behaviour");
  const dry = world();
  const d = await desk(dry, {}, 1, [], tmp(), { switchOn: false });
  assert.match(d.lines, /would merge/, "the dry run ignores the switch");
});
test("PLANTED same R id from another seat cannot hide a FAIL (A FAIL, B PASS, C PASS)", async () => {
  const w = world({
    comments: [
      { body: verdict("R-5", "seat-a", "FAIL") },
      { body: verdict("R-5", "seat-b") },
      { body: verdict("R-6", "seat-c") },
    ],
  });
  w.at(SHA).statuses = noMarks();
  assert.match((await refusedBy(w, "no-failed-review")).lines, /R-5 \(seat-a\) FAIL/);
  // The SAME seat's later PASS (a delta re-read, any R id) clears its own FAIL.
  const cleared = world({
    comments: [
      { body: verdict("R-5", "seat-a", "FAIL") },
      { body: verdict("R-55", "seat-a") },
      { body: verdict("R-6", "seat-c") },
    ],
  });
  cleared.at(SHA).statuses = noMarks();
  assert.ok((await desk(cleared)).merged);
});
test("PLANTED the merge is saved to desk-state.json before the Ops note (a SIGKILL after it loses nothing)", async () => {
  const w = world();
  let seen = null;
  const r = await desk(w, {}, 1, ["--apply"], tmp(), {
    onNote: (t, dir) => {
      if (/MERGED/.test(t))
        seen = JSON.parse(fs.readFileSync(path.join(dir, "desk-state.json"), "utf8"));
    },
  });
  assert.ok(r.merged);
  assert.deepEqual(
    seen?.recentMerges?.map((m) => m.pr),
    [9000],
  );
});
test("PLANTED too little budget left for a merge: refused before gh pr merge", async () => {
  const w = world();
  let t = T0;
  const r = await desk(w, { deskBudgetSec: 200, deskKillSec: 100 }, 1, ["--apply"], tmp(), {
    now: () => new Date((t += 20_000)), // every clock read is 20 s later
  });
  assert.ok(!r.merged, r.lines);
  assert.match(r.lines, /budget/);
});
test("PLANTED close+reopen is capped per run", async () => {
  const w = world({ testedLag: 50 });
  const r = await desk(w, { maxReopensPerRun: 0 });
  assert.ok(!w.calls.some((c) => c.startsWith("pr close")), r.lines);
  assert.match(r.lines, /reopen cap/);
});

// ── Read fixes R-646d / R-648d: delta R ids, fail closed on a malformed VERDICT, merge reserve ────────────
test("PLANTED a delta-id FAIL (R-646d) blocks; a d2-id PASS (R-597d2) counts", async () => {
  const w = world({
    comments: [
      { body: verdict("R-1", "pc-7") },
      { body: verdict("R-2", "mac-2") },
      { body: verdict("R-646d", "mac-3", "FAIL") },
    ],
  });
  w.at(SHA).statuses = noMarks();
  assert.match((await refusedBy(w, "no-failed-review")).lines, /R-646d \(mac-3\) FAIL/);
  const ok = world({
    comments: [{ body: verdict("R-1", "pc-7") }, { body: verdict("R-597d2", "mac-2") }],
  });
  ok.at(SHA).statuses = noMarks();
  assert.ok((await desk(ok)).merged);
});
test("PLANTED a VERDICT line naming this PR that does not parse refuses with a DESK ALERT", async () => {
  const bad = `VERDICT R-9 · mac-3 · #9000 at ${SHA.slice(0, 12)} · FAIL`;
  const w = world({
    comments: [{ body: verdict("R-1", "pc-7") }, { body: verdict("R-2", "mac-2") }, { body: bad }],
  });
  w.at(SHA).statuses = noMarks();
  const r = await refusedBy(w, "no-malformed-verdict");
  assert.ok(
    r.notes.some((n) => /DESK ALERT/.test(n) && /malformed VERDICT/.test(n)),
    r.notes.join("\n"),
  );
  // A malformed line about ANOTHER PR, or a non-member's, is not this PR's business.
  const other = world({
    comments: [
      { body: verdict("R-1", "pc-7") },
      { body: verdict("R-2", "mac-2") },
      { body: `VERDICT R-9 · mac-3 · #9001 at abc · FAIL` },
      { body: bad, assoc: "NONE" },
    ],
  });
  other.at(SHA).statuses = noMarks();
  assert.ok((await desk(other)).merged);
});
test("PLANTED a malformed VERDICT naming only full 40-hex OLDER heads does not block; anything else does", async () => {
  const two = [{ body: verdict("R-1", "pc-7") }, { body: verdict("R-2", "mac-2") }];
  const at = (body) => {
    const w = world({ comments: [...two, { body }] });
    w.at(SHA).statuses = noMarks();
    return w;
  };
  // The reader fixed things by pushing; the stale line names only a full 40-hex older head. It must not block forever.
  const old = "b".repeat(40);
  assert.ok((await desk(at(`VERDICT R-9 delta · mac-3 · #9000 at ${old} · FAIL`))).merged);
  assert.ok(
    (await desk(at(`VERDICT R-9 mac-3 #9000 FAIL (old head ${old.toUpperCase()})`))).merged,
  );
  // Anything else still refuses, with the edit-or-delete text: this head (full or any 7+ prefix, any case), a
  // short sha, no sha, an epoch-ms R id read as hex, a date after "at", a hex-looking word, an old sha plus a short one.
  for (const bad of [
    `VERDICT R-9 delta · mac-3 · #9000 at ${SHA} · FAIL`,
    `VERDICT R-9 · mac-3 · #9000 at ${"A".repeat(7)} · FAIL`,
    `VERDICT R-9 · mac-3 · #9000 at ${"b".repeat(12)} · FAIL`,
    `VERDICT R-9 · mac-3 · #9000 · FAIL`,
    `VERDICT R-1764612345678d · mac-3 · #9000 · FAIL`,
    `VERDICT R-9 · mac-3 · #9000 at 20261201 · FAIL`,
    `VERDICT R-9 · mac-3 · #9000 · FAIL (defaced build)`,
    `VERDICT R-9 delta · mac-3 · #9000 at ${old} · FAIL (see abc1234)`,
  ]) {
    const r = await refusedBy(at(bad), "no-malformed-verdict");
    assert.match(r.lines, /edit that comment, or delete it; a new comment does not clear it/);
  }
});
test("PINNED the merge reserve covers gh merge + gh view timeouts plus margin; deskKillSec is the job timeout", () => {
  assert.equal(MERGE_RESERVE_MS, 2 * GH_TIMEOUT_MS + 10_000);
  assert.equal(MERGE_RESERVE_MS, 130_000);
  const jobs = JSON.parse(fs.readFileSync(new URL("./jobs.json", import.meta.url), "utf8"));
  const job = (jobs.jobs ?? jobs).find((j) => j.id === "desk-apply");
  assert.equal(config.deskKillSec, job.timeoutSec);
});

// ---- Starvation: round robin + per-sha cache; run gates: repo public + master deploy finished ----
const prViews = (w) => w.calls.filter((c) => c.startsWith("pr view")).length;
const firstPr = (lines) => /^#(\d+) /m.exec(lines)?.[1];

test("rotate: oldest first after the cursor, wrapping; no cursor = oldest first", () => {
  assert.deepEqual(rotate([9003, 9001, 9002], 0), [9001, 9002, 9003]);
  assert.deepEqual(rotate([9003, 9001, 9002], 9001), [9002, 9003, 9001]);
  assert.deepEqual(rotate([9003, 9001, 9002], 9003), [9001, 9002, 9003]);
  assert.deepEqual(rotate([9003, 9001, 9002], 9999), [9001, 9002, 9003]);
});

test("PLANTED starvation: a run that runs out of budget resumes after the last PR it read, then wraps", async () => {
  // Every PR is refused in full (CONFLICTING is not cached). The clock moves 100 s per read, the budget is 150 s:
  // one PR per run. Oldest-first alone would read #9001 every run and never reach #9002 or #9003.
  const dir = tmp();
  const seen = [];
  for (let i = 0; i < 4; i++) {
    const w = world({
      mergeable: "CONFLICTING",
      list: [9001, 9002, 9003].map((number) => ({ number, headRefOid: SHA })),
    });
    let t = T0;
    const r = await desk(w, { deskBudgetSec: 150 }, 1, [], dir, {
      now: () => new Date((t += 100_000)),
    });
    assert.match(r.lines, /time budget 150s used/);
    seen.push(firstPr(r.lines));
  }
  assert.deepEqual(seen, ["9001", "9002", "9003", "9001"]);
  // A dry run keeps its own cursor; the live desk's state file is untouched.
  assert.ok(fs.existsSync(path.join(dir, "desk-dry-state.json")));
  assert.ok(!fs.existsSync(path.join(dir, "desk-state.json")));
});

test("PLANTED a database-path refusal is cached at its head sha: the next run makes no per-PR gh call", async () => {
  const dir = tmp();
  const files = [{ filename: "apps/api/prisma/migrations/1_x/migration.sql" }];
  const w1 = world({ files, row: { headRefOid: SHA } });
  const r1 = await desk(w1, {}, 1, ["--apply"], dir);
  assert.ok(prViews(w1) > 0);
  assert.match(r1.lines, /REFUSED no-database-paths: waits for a migration sitting/);
  assert.match(r1.state, /"sticky"/);

  const w2 = world({ files, row: { headRefOid: SHA } });
  const r2 = await desk(w2, {}, 1, ["--apply"], dir);
  assert.equal(prViews(w2), 0, w2.calls.join("\n"));
  assert.ok(!w2.calls.some((c) => /pulls\/\d+\/files|check-runs|comments/.test(c)));
  assert.match(r2.lines, /REFUSED no-database-paths: .*\(cached at this sha\)/);
  assert.ok(!r2.merged);

  // A new head sha, or a changed database-path config, reads the PR in full again.
  const w3 = world({ head: OTHER, files, row: { headRefOid: OTHER } });
  await desk(w3, {}, 1, ["--apply"], dir);
  assert.ok(prViews(w3) > 0);
  const w4 = world({
    head: OTHER,
    files: [{ filename: "scripts/x.mjs" }],
    row: { headRefOid: OTHER },
  });
  const r4 = await desk(w4, { dbPrefixes: ["apps/api/prisma/seed/"] }, 1, ["--apply"], dir);
  assert.ok(prViews(w4) > 0);
  assert.ok(r4.merged, r4.lines);
});

test("PLANTED never-merge and draft rows are refused from the PR list alone, at no budget", async () => {
  const w = world({
    list: [
      { number: 4467, headRefOid: SHA, isDraft: false },
      { number: 9002, headRefOid: SHA, isDraft: true },
    ],
  });
  const r = await desk(w);
  assert.equal(prViews(w), 0);
  assert.match(r.lines, /#4467 behind=\? REFUSED not-never-merge: on the never-merge list/);
  assert.match(r.lines, /#9002 behind=\? REFUSED not-draft: draft/);
  assert.ok(!r.merged);
});

test("cheapRefusal: no head sha in the row means a full read; a cache entry for another sha is ignored", () => {
  const sticky = {
    9000: {
      sha: OTHER,
      print: JSON.stringify([config.dbPrefixes, config.neverMergePaths]),
      gates: [{ name: "no-database-paths", detail: "x" }],
    },
  };
  assert.equal(cheapRefusal({ number: 9000 }, config, sticky), null);
  assert.equal(cheapRefusal({ number: 9000, headRefOid: SHA }, config, sticky), null);
  assert.equal(
    cheapRefusal({ number: 9000, headRefOid: OTHER }, config, sticky).gates[0].name,
    "no-database-paths",
  );
  assert.deepEqual(STATIC_AT_SHA, ["no-database-paths", "no-never-merge-paths"]);
});

test("PLANTED repo PRIVATE: an apply run merges nothing, reads no PR, and notes Ops once per reason", async () => {
  const dir = tmp();
  const w1 = world({ visibility: "private" });
  const r1 = await desk(w1, {}, 1, ["--apply"], dir);
  assert.ok(!r1.merged);
  assert.equal(prViews(w1), 0);
  assert.match(r1.lines, /run gate REFUSED repo-public: repo is private/);
  assert.equal(r1.notes.length, 1);
  assert.match(r1.notes[0], /desk PAUSED .*repo-public/);
  assert.deepEqual(JSON.parse(r1.summary).paused, ["repo-public"]);

  const w2 = world({ visibility: "private" });
  const r2 = await desk(w2, {}, 1, ["--apply"], dir);
  assert.equal(r2.notes.length, 0); // same reason: no second note

  const w3 = world();
  const r3 = await desk(w3, {}, 1, ["--apply"], dir);
  assert.ok(r3.merged, r3.lines);
  assert.match(r3.notes[0], /run gates clear again/);
});

test("PLANTED master deploy not finished (pending, failed, missing service) or unreadable: apply pauses", async () => {
  const ctx = config.deployStatusContexts;
  const cases = [
    [
      { deploy: ctx.map((context, i) => ({ context, state: i ? "success" : "pending" })) },
      /=pending/,
    ],
    [
      { deploy: ctx.map((context, i) => ({ context, state: i ? "success" : "failure" })) },
      /=failure/,
    ],
    [{ deploy: ctx.slice(1).map((context) => ({ context, state: "success" })) }, /=missing/],
  ];
  for (const [o, re] of cases) {
    const w = world(o);
    const r = await desk(w);
    assert.ok(!r.merged);
    assert.match(
      r.lines,
      /run gate REFUSED last-deploy-success: master eeeeeeeeee deploy not finished/,
    );
    assert.match(r.lines, re);
  }
  const w = world({ visibilityError: "HTTP 502" });
  const r = await desk(w);
  assert.ok(!r.merged);
  assert.match(r.lines, /run gate REFUSED repo-public: visibility unknown: HTTP 502/);
  const none = await desk(world(), { deployStatusContexts: [] });
  assert.ok(!none.merged);
  assert.match(none.lines, /no deployStatusContexts in config/);
});

test("PLANTED a dry run with the repo PRIVATE still reads every PR and shows the run gate on each", async () => {
  const w = world({ visibility: "private" });
  const r = await desk(w, {}, 1, []);
  assert.ok(prViews(w) > 0);
  assert.match(r.lines, /#9000 behind=0 REFUSED repo-public: repo is private/);
  assert.equal(r.notes.length, 0);
});

test("PLANTED the repo goes PRIVATE during the run: the live re-read right before the merge refuses it", async () => {
  let reads = 0;
  const w = world({ visibility: () => (++reads === 1 ? "public" : "private") });
  const r = await desk(w);
  assert.ok(!r.merged, r.lines);
  assert.equal(reads, 2);
  assert.match(r.lines, /=> REFUSE run gate before merge: repo-public: repo is private/);
});

test("PLANTED slow pre-merge run-gate reads eat the merge reserve: refused before gh pr merge (R-748)", async () => {
  // Each pre-merge read succeeds but takes 59 s (under the 60 s gh timeout): 118 s of the 240 s kill gone,
  // 122 s left, less than MERGE_RESERVE_MS (130 s). Read after the reserve check, the merge would start.
  let t = T0;
  let reads = 0;
  const w = world({
    visibility: () => {
      if (++reads === 2) t += 59_000;
      return "public";
    },
    onDeployRead: () => {
      if (reads === 2) t += 59_000;
    },
  });
  const r = await desk(w, {}, 1, ["--apply"], tmp(), { now: () => new Date(t) });
  assert.equal(reads, 2);
  assert.ok(!r.merged, r.lines);
  assert.match(r.lines, /=> REFUSE time budget: \d+s before the job kill/);
});

test("PLANTED run gates fail closed: an unreadable deploy status or an unknown visibility refuses", async () => {
  const r1 = await desk(world({ deployError: "HTTP 502" }));
  assert.ok(!r1.merged, r1.lines);
  assert.match(
    r1.lines,
    /run gate REFUSED last-deploy-success: master deploy status unknown: HTTP 502/,
  );
  // A visibility GitHub does not name (field missing, or an enterprise "internal") is not public.
  for (const visibility of [() => undefined, "internal"]) {
    const w = world({ visibility });
    const gh = w.gh;
    if (typeof visibility === "function")
      w.gh = (args) =>
        args[0] === "api" && args[1] === `repos/${config.repo}`
          ? (w.calls.push("api repo"), "{}")
          : gh(args);
    const r = await desk(w);
    assert.ok(!r.merged, r.lines);
    assert.match(r.lines, /run gate REFUSED repo-public: repo is (unknown|internal)/);
  }
});

// ---- Mac read on #4793 (with R-748) ----
test("PLANTED a dry run sees the live desk's holds and recentMerges, and never writes desk-state.json", async () => {
  const dir = tmp();
  const live = {
    holds: { 9000: SHA },
    recentMerges: [
      {
        pr: 8999,
        files: ["scripts/x.mjs"],
        mergeCommit: "e".repeat(40),
        at: "2026-11-30T00:00:00Z",
      },
    ],
    cursor: 4242,
  };
  seedState(dir, live);
  const before = fs.readFileSync(path.join(dir, "desk-state.json"), "utf8");
  const r = await desk(world(), {}, 1, [], dir);
  assert.match(r.lines, /REFUSED not-held: held after a desk alert/);
  assert.doesNotMatch(r.lines, /would merge/);
  const r2 = await desk(world({ testedLag: 3 }), {}, 1, [], dir);
  assert.match(r2.lines, /REFUSED no-overlap-since-test: #8999 merged after the tested base/);
  assert.equal(fs.readFileSync(path.join(dir, "desk-state.json"), "utf8"), before);
  const dry = JSON.parse(fs.readFileSync(path.join(dir, "desk-dry-state.json"), "utf8"));
  assert.deepEqual(Object.keys(dry).sort(), ["cursor", "sticky"]);
});

test("PLANTED corrupt desk state (wrong types, broken cache entries) never aborts a run: the PR is read in full", async () => {
  const print = JSON.stringify([config.dbPrefixes ?? [], config.neverMergePaths ?? []]);
  const bad = [
    {
      sticky: "garbage",
      holds: [],
      notes: 7,
      reopens: null,
      recentMerges: {},
      runGateNote: 3,
      cursor: "x",
    },
    { sticky: { 9000: { sha: SHA, print, gates: "x" } } },
    { sticky: { 9000: { sha: SHA, print, gates: [null] } } },
    { sticky: { 9000: { sha: SHA, print, gates: [{ name: 5 }] } } },
    { sticky: { 9000: null } },
    { recentMerges: [null, 7, { pr: 1 }] },
  ];
  for (const st of bad) {
    const dir = tmp();
    seedState(dir, st);
    const w = world({
      row: { headRefOid: SHA },
      list: [
        { number: 9000, headRefOid: SHA },
        { number: 9001, headRefOid: SHA },
      ],
    });
    // desk() asserts exit 0 (a run that throws returns 1). The first PR is read in full and merged (no cached
    // refusal survives a broken entry); the run carries on to the second (the fake then reports it MERGED).
    const r = await desk(w, { maxMergesPerRun: 2 }, 1, ["--apply"], dir);
    const why = `${JSON.stringify(st)}\n${r.lines}`;
    assert.ok(r.merged, why);
    assert.match(r.lines, /#9000 behind=0 => MERGED/, why);
    assert.match(r.lines, /#9001 behind=0 => REFUSE/, why);
    assert.match(r.lines, /desk: 2 open PRs, 1 merged/, why);
  }
});

test("PLANTED cheap refusals are budget-aware: slow Ops notes stop the run at the budget", async () => {
  let t = T0;
  const list = [9001, 9002, 9003, 9004, 9005].map((number) => ({
    number,
    headRefOid: SHA,
    isDraft: true,
  }));
  const r = await desk(world({ list }), { deskBudgetSec: 150 }, 1, ["--apply"], tmp(), {
    now: () => new Date(t),
    onNote: () => (t += 100_000), // each Ops note takes 100 s
  });
  assert.match(r.lines, /time budget 150s used/);
  assert.equal(r.notes.length, 2, r.lines);
});

test("PINNED only ok === true passes a gate: unexpected values (missing, truthy, strings) refuse", () => {
  assert.equal(gatesPass([{ name: "a", ok: true }]), true);
  for (const ok of [undefined, null, 1, "true", "yes", {}, [], false])
    assert.equal(
      gatesPass([
        { name: "a", ok: true },
        { name: "b", ok },
      ]),
      false,
      String(ok),
    );
  assert.equal(gatesPass([]), false);
  assert.equal(gatesPass(undefined), false);
  assert.equal(gatesPass([null]), false);
});

test("testedBase reads the base from a D0 run's log", () => {
  // D0 (2026-12-02): CI builds the PR tree itself (ci.yml RF_TESTED_MERGE). The Parity log first shows the
  // checkout of the PR HEAD (its own subject, no "Merge" line), then the tested-merge step's echo, which
  // keeps GitHub's old format so this reader and gated-merge.sh need no change.
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  const repo = "acme/repo";
  const calls = [];
  const gh = (args) => {
    calls.push(args);
    const a = args.join(" ");
    if (a.includes(`actions/runs?head_sha=${head}`))
      return [
        JSON.stringify([700, ".github/workflows/ci.yml", "pull_request"]),
        JSON.stringify([701, ".github/workflows/ci.yml", "pull_request"]),
        JSON.stringify([702, ".github/workflows/light-check.yml", "pull_request"]),
      ].join("\n");
    if (a.includes("actions/runs/701/jobs"))
      return JSON.stringify({
        jobs: [
          { id: 9001, name: "Resolve merge", conclusion: "success" },
          { id: 9002, name: "Parity", conclusion: "success" },
        ],
      });
    if (a.includes("actions/jobs/9002/logs"))
      return [
        "2026-12-02T08:30:01.1234567Z HEAD is now at aaaaaaa fix(acme): the PR's own commit",
        '2026-12-02T08:30:03.1234567Z ##[group]Run bash -c "$RF_TESTED_MERGE"',
        `2026-12-02T08:30:04.1234567Z HEAD is now at 1234567 Merge ${head} into ${base}`,
      ].join("\n");
    throw new Error(`unexpected gh call: ${a}`);
  };
  assert.deepEqual(testedBase(gh, repo, head), { base, runId: 701 });
  assert.ok(calls.at(-1).includes("--allow-escape-sequences"));
});

// A stub `rf` is a real child process, so the failure shapes are execFileSync's own, not hand-built objects.
const stubRf =
  (code, { stderr = "", sleepMs = 0, timeout } = {}) =>
  () =>
    execFileSync(
      process.execPath,
      [
        "-e",
        `process.stderr.write(${JSON.stringify(stderr)}); setTimeout(() => process.exit(${code}), ${sleepMs});`,
      ],
      { stdio: ["ignore", "pipe", "pipe"], timeout, windowsHide: true },
    );
const failure = (stub) => {
  try {
    stub();
  } catch (e) {
    return e;
  }
  assert.fail("the stub rf was meant to fail");
};

test("opsNoteReason: exit code plus the FIRST stderr line", () => {
  const e = failure(stubRf(3, { stderr: "board locked by pid 41\nstack line 2\n" }));
  assert.equal(opsNoteReason(e), "exit 3: board locked by pid 41");
});
test("PLANTED opsNoteReason: a failing rf with EMPTY stderr still prints a reason (the empty Buffer is truthy)", () => {
  const e = failure(stubRf(1));
  assert.equal(String(e.stderr), "", "the stub printed nothing");
  assert.ok(e.stderr, "an empty Buffer is truthy, which is what hid the reason");
  const reason = opsNoteReason(e);
  assert.match(reason, /^exit 1: \S/, reason);
  assert.notEqual(reason.trim(), "exit 1:");
});
test("opsNoteReason: a rf killed for running long reads 'timeout 30s' (the writer is busy)", () => {
  const e = failure(stubRf(0, { sleepMs: 5000, timeout: 200 }));
  assert.equal(opsNoteReason(e, 30_000), "timeout 30s");
  assert.equal(opsNoteReason(e), "timeout 30s");
});
test("opsNoteReason: no error detail at all still says something", () => {
  assert.match(opsNoteReason({}), /^exit \?: no output$/);
  assert.match(opsNoteReason(undefined), /^exit \?: no output$/);
});
test("PLANTED a failing Ops note prints its reason in the desk log and never stops the merge", async () => {
  const w = world();
  const r = await desk(w, {}, 1, ["--apply"], tmp(), {
    onNote: () => stubRf(7, { stderr: "ECONNREFUSED 127.0.0.1:4417\nmore\n" })(),
  });
  assert.ok(r.merged, r.lines);
  assert.match(r.lines, /desk: ops note failed: exit 7: ECONNREFUSED 127\.0\.0\.1:4417/);
  assert.doesNotMatch(r.lines, /ops note failed: *(\n|$)/);
});

// ---- ui-captures: Tier 2 UI needs captures at 1440/768/390 from one host, at the head, before a merge ----
// #4684's shape (a list-kit change under apps/web/components with its tests, no captures comment) is the fixture:
// the desk merged it at 06:40Z with no captures comment at all. The comment is machine-checkable on its first line:
//   CAPTURES · #<pr> at <40-char sha> · 1440,768,390 · host=<machine> · os=<os> · chromium=<version>
const UI_4684 = [
  "apps/web/components/list-kit/ColumnPicker.tsx",
  "apps/web/components/list-kit/ColumnPicker.test.tsx",
  "apps/web/components/list-kit/ListShell.tsx",
  "apps/web/components/list-kit/ListShell.test.tsx",
  "apps/web/components/list-kit/useListKit.ts",
  "apps/web/components/list-kit/useListKit.test.tsx",
].map((filename) => ({ filename }));
const capturesLine = (o = {}) =>
  `CAPTURES · #${o.pr ?? 9000} at ${o.sha ?? SHA} · ${o.widths ?? "1440,768,390"} · host=${o.host ?? "pc-1"} · os=${o.os ?? "Windows 10 x64"} · chromium=${o.chromium ?? "156.0.8078.4"}`;
const captures = (o = {}, extra = "\n\n- list-1440.png\n- list-768.png\n- list-390.png") =>
  capturesLine(o) + extra;

test("PLANTED #4684's shape (UI files, no captures comment) is refused by ui-captures", async () => {
  const w = world({ files: UI_4684 });
  const r = await refusedBy(w, "ui-captures");
  assert.match(r.lines, /CAPTURES · #9000 at a{40} · 1440,768,390 · host=/);
  assert.ok(!w.calls.some((c) => c.startsWith("pr merge")));
});
test("PLANTED a CAPTURES first line at the head (all widths, host, os, chromium) lets the UI PR merge", async () => {
  const w = world({ files: UI_4684, comments: [{ body: captures() }] });
  const r = await desk(w);
  assert.ok(r.merged, r.lines);
});
test("PLANTED captures that must NOT count: wrong PR, older head, short sha, missing width, empty host, VERDICT, untrusted", async () => {
  const bodies = [
    [{ body: captures({ pr: 9001 }) }], // another PR
    [{ body: captures({ sha: OTHER }) }], // an older head
    [{ body: captures({ sha: SHA.slice(0, 10) }) }], // not the 40-char sha
    [{ body: captures({ widths: "1440,768" }) }], // 390 missing
    [{ body: captures({ widths: "1440,390" }) }], // 768 missing
    [{ body: captures({ widths: "1440,768,3900" }) }], // 390 is not 3900
    [{ body: captures({ host: "" }) }], // host not filled in
    [{ body: captures({ os: " " }) }],
    [{ body: captures({ chromium: "" }) }],
    [{ body: `Captures for ${SHA}\n1440 768 390 host pc-1` }], // free text, not the first-line format
    [{ body: `looks fine\n\n${captures()}` }], // the CAPTURES line is not the first line
    [{ body: verdict("R-1", "pc-7") + "\n" + captures() }], // a VERDICT comment
    [{ body: captures(), assoc: "NONE" }], // not a member
  ];
  for (const comments of bodies) {
    const w = world({ files: UI_4684, comments });
    await refusedBy(w, "ui-captures");
  }
});
test("a CAPTURES line may use | for the dots and ** around it; a later body line never changes the verdict", async () => {
  const bar = captures().replaceAll(" · ", " | ");
  for (const body of [bar, `**${captures()}**`, captures({}, "\n\nnote: host=other 9999")]) {
    const w = world({ files: UI_4684, comments: [{ body }] });
    assert.ok((await desk(w)).merged, body);
  }
});
test("ui-captures applies only to UI files: tests, e2e, lib, api and docs are not gated", async () => {
  const notUi = [
    [{ filename: "apps/web/components/list-kit/ListShell.test.tsx" }],
    [{ filename: "apps/web/components/__tests__/x.tsx" }],
    [{ filename: "apps/web/app/(dashboard)/orders/page.test.tsx" }],
    [{ filename: "apps/web/e2e/orders.spec.ts" }],
    [{ filename: "apps/web/lib/format.ts" }],
    [{ filename: "apps/mobile/lib/totals.ts" }],
    [{ filename: "apps/api/src/orders/orders.service.ts" }],
  ];
  for (const files of notUi) {
    const w = world({ files });
    const r = await desk(w);
    assert.doesNotMatch(r.lines, /ui-captures/, JSON.stringify(files));
  }
});
test("ui-captures gates web app pages and components and mobile app and components", async () => {
  for (const filename of [
    "apps/mobile/app/(tabs)/orders.tsx",
    "apps/mobile/components/OrderRow.tsx",
    "apps/web/app/(dashboard)/invoices/page.tsx",
    "apps/web/app/globals.css",
    "apps/web/components/list-kit/useListKit.ts",
  ]) {
    await refusedBy(world({ files: [{ filename }] }), "ui-captures");
  }
});
test("isUiPath: UI source under the configured prefixes, never tests", () => {
  const ui = (f) => isUiPath(f, config);
  assert.ok(ui("apps/web/components/list-kit/ListShell.tsx"));
  assert.ok(ui("apps/web/components/list-kit/useListKit.ts"));
  assert.ok(ui("apps/web/app/(dashboard)/orders/page.tsx"));
  assert.ok(ui("apps/mobile/app/(tabs)/index.tsx"));
  assert.ok(ui("apps/mobile/components/OrderRow.tsx"));
  assert.ok(!ui("apps/web/components/list-kit/ListShell.test.tsx"));
  assert.ok(!ui("apps/web/components/__tests__/ListShell.tsx"));
  assert.ok(!ui("apps/web/lib/x.ts"));
  assert.ok(!ui("apps/api/src/x.ts"));
  assert.ok(!ui("docs/apps/web/components/x.tsx"));
});
test("config pins the lead's UI prefixes and widths", () => {
  assert.deepEqual(config.uiCapturePrefixes, [
    "apps/web/app/",
    "apps/web/components/",
    "apps/mobile/app/",
    "apps/mobile/components/",
  ]);
  assert.deepEqual(config.uiCaptureWidths, [1440, 768, 390]);
});

// ---- W-1955: the desk merges only docs-only PRs when config.docsOnlyOnly is set (the tracked default).
test("docs-only-desk: the tracked config sets docsOnlyOnly", () => {
  assert.equal(loadConfig().docsOnlyOnly, true);
});
test("docs-only-desk: a green docs-only PR merges; a green code PR is refused by docs-only-desk", async () => {
  const cfg = { docsOnlyOnly: true };
  // R-3173: the desk allowlist is code-map, lessons and docs only; any other .md refuses.
  for (const filename of [
    "CLAUDE.md",
    ".claude/skills/x/SKILL.md",
    "apps/web/README.md",
    ".claude/agents/a.md",
    ".claude/hooks/h.mjs",
    ".github/x.yml",
  ]) {
    const w = world({ files: [{ filename }] });
    w.at(SHA).runs = [green(1, "pr-form")];
    w.at(SHA).statuses.pop();
    w.at(SHA).message = "docs: x";
    await refusedBy(w, "docs-only-desk", cfg, 2);
  }
  const docs = world({ files: [{ filename: ".claude/code-map/generated/a.json" }] });
  docs.at(SHA).runs = [green(1, "pr-form")];
  docs.at(SHA).statuses.pop();
  docs.at(SHA).message = "docs(code-map): auto-refresh";
  {
    const d = await desk(docs, cfg, 2);
    assert.ok(d.merged, d.lines);
  }
  const code = world();
  const r = await refusedBy(code, "docs-only-desk", cfg);
  assert.match(r.lines, /deskDocsGlobs/);
  // the same code PR merges when the option is off (the old behaviour is one line of config away)
  assert.ok((await desk(world(), { docsOnlyOnly: false })).merged);
});

// ---- W-1956: a desk docs PR needs no lead mark when the scripted docs check passes at its head.
const REG = registrySource().prefix;
/** A docs PR with no review marks and no builder status: the shape of a bot or bookkeeping PR. */
function docsWorld(files, extraRuns = []) {
  const w = world({ files });
  w.at(SHA).runs = [green(1, "pr-form"), ...extraRuns];
  w.at(SHA).statuses = [];
  w.at(SHA).message = "docs: bookkeeping";
  return w;
}
const docsCfg = { docsOnlyOnly: true };
const spyCheck = (verdict) => {
  const calls = [];
  const fn = async (a) => (calls.push(a), verdict);
  fn.calls = calls;
  return fn;
};
test("W-1956: #5461's shape (generated code-map refresh, 13k lines, no marks) merges on a passing docs check", async () => {
  const w = docsWorld([
    { filename: ".claude/code-map/generated/a.json", additions: 9000, deletions: 4000 },
    { filename: ".claude/code-map/_meta.json" },
  ]);
  const check = spyCheck({ ok: true, reasons: [] });
  const d = await desk(w, docsCfg, 2, ["--apply"], tmp(), { docsCheck: check });
  assert.ok(d.merged, d.lines);
  assert.equal(check.calls.length, 1);
  assert.equal(check.calls[0].sha, SHA);
});
test("W-1956: #5455's shape (bug and status files, light-check green, no marks) merges", async () => {
  const w = docsWorld(
    [{ filename: `${REG}/bugs/B1579.md` }, { filename: `${REG}/status/B1579.json` }],
    [green(3, "light-check")],
  );
  const d = await desk(w, docsCfg, 2);
  assert.ok(d.merged, d.lines);
});
test("W-1956: a campaign PR with no light-check run is refused (campaign-check's CI lane must have run)", async () => {
  const w = docsWorld([{ filename: `${REG}/bugs/B1579.md` }]);
  const r = await refusedBy(w, "required-checks-present", docsCfg, 2);
  assert.match(r.lines, /light-check/);
});
test("W-1956: the ledger and the board are never desk docs", async () => {
  for (const f of ["bugs.jsonl", "board.json"]) {
    const w = docsWorld([{ filename: `${REG}/${f}` }], [green(3, "light-check")]);
    await refusedBy(w, "docs-only-desk", docsCfg, 2);
  }
});
test("W-1956: a code path mixed into a docs PR is refused by docs-only-desk, and the check never runs", async () => {
  const w = docsWorld([{ filename: "docs/x.md" }, { filename: "scripts/x.mjs" }]);
  const check = spyCheck({ ok: true, reasons: [] });
  const d = await desk(w, docsCfg, 2, ["--apply"], tmp(), { docsCheck: check });
  assert.ok(!d.merged);
  assert.match(d.lines, /REFUSED docs-only-desk/);
  assert.equal(check.calls.length, 0);
});
test("W-1956: a failing docs check refuses, and a lead mark does not rescue it", async () => {
  const w = docsWorld([{ filename: "docs/x.md" }]);
  w.at(SHA).statuses = [builderStatus, ...marks()];
  const bad = spyCheck({ ok: false, reasons: ["leak: 1 hit in docs/x.md"] });
  const d = await desk(w, docsCfg, 2, ["--apply"], tmp(), { docsCheck: bad });
  assert.ok(!d.merged, d.lines);
  assert.match(d.lines, /REFUSED docs-check: leak: 1 hit in docs\/x\.md/);
});
test("W-1956: a code PR keeps every gate: no marks refuses it, the docs check is never asked", async () => {
  const w = world();
  w.at(SHA).statuses = [builderStatus];
  const check = spyCheck({ ok: true, reasons: [] });
  const d = await desk(w, { docsOnlyOnly: false }, 1, ["--apply"], tmp(), { docsCheck: check });
  assert.ok(!d.merged, d.lines);
  assert.match(d.lines, /REFUSED marks-on-this-sha/);
  assert.equal(check.calls.length, 0);
  // with docsOnlyOnly on, the same code PR is refused by docs-only-desk and the check is still not asked
  const d2 = await desk(w, docsCfg, 1, ["--apply"], tmp(), { docsCheck: check });
  assert.ok(!d2.merged);
  assert.equal(check.calls.length, 0);
});
test("W-1956: a failed review still blocks a docs PR the check passed", async () => {
  const w = docsWorld([{ filename: "docs/x.md" }]);
  w.at(SHA).statuses = [
    { context: "review/pass-1", state: "failure", description: desc("R-1", "s1") },
  ];
  const d = await desk(w, docsCfg, 2);
  assert.ok(!d.merged, d.lines);
  assert.match(d.lines, /REFUSED no-failed-review/);
});

// ---- W-1956 fix round 1 (R-3174)
test("R-3174 row 2: a head that moves between the read and the merge is refused", async () => {
  const w = docsWorld([{ filename: "docs/x.md" }]);
  w.headAfter = "f".repeat(40);
  const check = spyCheck({ ok: true, reasons: [] });
  const d = await desk(w, docsCfg, 2, ["--apply"], tmp(), { docsCheck: check });
  assert.ok(!d.merged, d.lines);
  assert.match(d.lines, /head moved/);
});
test("R-3174 row 3: no check runs at all is refused before the docs check is called", async () => {
  const w = docsWorld([{ filename: "docs/x.md" }]);
  w.at(SHA).runs = [];
  const check = spyCheck({ ok: true, reasons: [] });
  const d = await desk(w, docsCfg, 2, ["--apply"], tmp(), { docsCheck: check });
  assert.ok(!d.merged, d.lines);
  assert.match(d.lines, /REFUSED some-check-passed/);
  assert.equal(check.calls.length, 0);
});
test("R-3174 row 3: red CI is refused before the docs check is called", async () => {
  const w = docsWorld([{ filename: "docs/x.md" }]);
  w.at(SHA).runs = [{ ...green(1, "pr-form"), conclusion: "failure" }];
  const check = spyCheck({ ok: true, reasons: [] });
  const d = await desk(w, docsCfg, 2, ["--apply"], tmp(), { docsCheck: check });
  assert.ok(!d.merged, d.lines);
  assert.match(d.lines, /REFUSED checks-green/);
  assert.equal(check.calls.length, 0);
});
test("R-3174 row 4: zero marks needs tier 2; tier 1 keeps its marks and never asks the check", async () => {
  const w = docsWorld([{ filename: "docs/x.md" }]);
  const check = spyCheck({ ok: true, reasons: [] });
  const d = await desk(w, docsCfg, 1, ["--apply"], tmp(), { docsCheck: check });
  assert.ok(!d.merged, d.lines);
  assert.match(d.lines, /REFUSED marks-on-this-sha/);
  assert.equal(check.calls.length, 0);
});
test("R-3174 row 4: a classifier error (tier 1 fallback) keeps its marks", async () => {
  const w = docsWorld([{ filename: "docs/x.md" }]);
  const check = spyCheck({ ok: true, reasons: [] });
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "desk-apply.on"), "");
  const d = await desk(w, docsCfg, 9, ["--apply"], dir, { docsCheck: check });
  assert.ok(!d.merged, d.lines);
  assert.equal(check.calls.length, 0);
});
test("R-3174 row 4: a fork PR keeps its marks", async () => {
  const w = docsWorld([{ filename: "docs/x.md" }]);
  w.fork = true;
  const check = spyCheck({ ok: true, reasons: [] });
  const d = await desk(w, docsCfg, 2, ["--apply"], tmp(), { docsCheck: check });
  assert.ok(!d.merged, d.lines);
  assert.match(d.lines, /REFUSED marks-on-this-sha/);
  assert.equal(check.calls.length, 0);
});
test("R-3174 row 4: a non-member author keeps its marks", async () => {
  for (const author of ["CONTRIBUTOR", "NONE", "FIRST_TIME_CONTRIBUTOR", undefined]) {
    const w = docsWorld([{ filename: "docs/x.md" }]);
    w.author = author ?? "";
    const check = spyCheck({ ok: true, reasons: [] });
    const d = await desk(w, docsCfg, 2, ["--apply"], tmp(), { docsCheck: check });
    assert.ok(!d.merged, d.lines);
    assert.equal(check.calls.length, 0);
  }
});
test("R-3174 row 8: the author's role comes from the REST pull, never an unknown gh pr view field", async () => {
  const w = docsWorld([{ filename: "docs/x.md" }]);
  const d = await desk(w, docsCfg, 2);
  assert.ok(d.merged, d.lines);
  assert.ok(w.calls.some((c) => /^api repos\/\S+\/pulls\/9000 -q \.author_association$/.test(c)));
  assert.ok(!w.calls.some((c) => c.includes("authorAssociation")));
});
