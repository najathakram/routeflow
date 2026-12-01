import test from "node:test";
import assert from "node:assert/strict";
import { evaluatePrForm, run, DESIGN_GATE_MODE } from "./pr-form.mjs";

const f = (filename, additions = 1, deletions = 0) => ({ filename, additions, deletions });
const base = {
  headRef: "feat/x",
  actor: "someone",
  body: "## Design Gate\nok",
  headMessage: "feat: x\n\nBookkeeping-Follow-Up: pending",
  // These cases are about presence, trailer and size; gate CONTENT is pr-form-gate.test.mjs (C4).
  checkGate: () => [],
};

test("code PR with trailer and Design Gate passes", () => {
  const r = evaluatePrForm({ ...base, files: [f("apps/api/src/a.ts")] });
  assert.deepEqual(r.errors, []);
});
test("code PR without trailer fails", () => {
  const r = evaluatePrForm({ ...base, headMessage: "feat: x", files: [f("apps/api/src/a.ts")] });
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /Bookkeeping-Follow-Up/);
});
// #4727: a "merge master" commit as the PR head carries no trailer of its own.
const MERGE = "Merge remote-tracking branch 'origin/master' into feat/x";
test("a merge-master head whose last real commit carries the trailer passes", () => {
  const r = evaluatePrForm({
    ...base,
    headMessage: MERGE,
    lastCommitMessage: "feat: x\n\nBookkeeping-Follow-Up: pending",
    files: [f("apps/api/src/a.ts")],
  });
  assert.deepEqual(r.errors, []);
});
test("a merge-master head with no trailer on it or on the last real commit fails", () => {
  const r = evaluatePrForm({
    ...base,
    headMessage: MERGE,
    lastCommitMessage: "feat: x",
    files: [f("apps/api/src/a.ts")],
  });
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /Bookkeeping-Follow-Up/);
});
test("a gate named only in the last real commit's body counts too", () => {
  const r = evaluatePrForm({
    ...base,
    body: "",
    headMessage: MERGE,
    lastCommitMessage:
      "feat: x\n\nDesign-Gate: local-assets/specs/x.md\nBookkeeping-Follow-Up: pending",
    files: [f("apps/api/src/a.ts")],
  });
  assert.deepEqual([r.errors, r.warnings], [[], []]);
});
test("missing Design Gate: a warning in warn mode (tonight's default), an error in error mode", () => {
  assert.equal(DESIGN_GATE_MODE, "warn");
  const noGate = { ...base, body: "no gate", files: [f("scripts/x.mjs")] };
  const warn = evaluatePrForm(noGate);
  assert.deepEqual(warn.errors, []);
  assert.match(warn.warnings.join(), /Design Gate/);
  const err = evaluatePrForm({ ...noGate, designGateMode: "error" });
  assert.match(err.errors.join(), /Design Gate/);
  assert.equal(err.warnings.length, 0);
});
test("Design Gate is found as a body heading starting with the words, or in the head commit body", () => {
  const files = [f("scripts/x.mjs")];
  const ok = (over) =>
    evaluatePrForm({ ...base, ...over, files, designGateMode: "error" }).errors.length === 0;
  assert.ok(ok({ body: "### Design Gate (Lite)\n- G1" }));
  assert.ok(!ok({ body: "## Not a Design Gate\n" }));
  assert.ok(
    ok({ body: "", headMessage: "feat: x\n\nDesign Gate: lite\n\nBookkeeping-Follow-Up: pending" }),
  );
  assert.ok(
    ok({
      body: "",
      headMessage:
        "feat: x\n\nDesign-Gate: local-assets/specs/a.md\nBookkeeping-Follow-Up: pending",
    }),
  );
  assert.ok(
    !ok({
      body: "",
      headMessage: "feat: Design Gate in the subject only\n\nBookkeeping-Follow-Up: pending",
    }),
  );
});
test("a revert (Revert subject AND revert-* branch) passes with a notice even without trailer or gate", () => {
  const revert = {
    ...base,
    headRef: "revert-4609-docs/bookkeeping-w54",
    headMessage: 'Revert "feat: x"\n\nThis reverts commit abc.',
    body: "",
    files: [f("apps/api/src/a.ts")],
  };
  assert.deepEqual(evaluatePrForm(revert), { errors: [], warnings: [], skipped: "revert" });
  // a Revert subject on an ordinary branch is checked as normal: the trailer is still required
  const r = evaluatePrForm({ ...revert, headRef: "feat/x" });
  assert.equal(r.skipped, undefined);
  assert.match(r.errors.join(), /Bookkeeping-Follow-Up/);
  // a revert-* branch whose head is not a Revert commit is checked as normal too
  assert.match(
    evaluatePrForm({ ...revert, headMessage: "feat: y" }).errors.join(),
    /Bookkeeping-Follow-Up/,
  );
});
test("docs-only PR needs neither", () => {
  const r = evaluatePrForm({
    ...base,
    headMessage: "docs: y",
    body: "",
    files: [f("docs/a.md"), f(".claude/code-map/INDEX.md")],
  });
  assert.deepEqual(r.errors, []);
});
test("code PR that updates the code map in the same diff needs no trailer", () => {
  const r = evaluatePrForm({
    ...base,
    headMessage: "feat: x",
    files: [f("apps/api/src/a.ts"), f(".claude/code-map/api.md")],
  });
  assert.deepEqual(r.errors, []);
});
test("test-only changes are not code", () => {
  const r = evaluatePrForm({
    ...base,
    headMessage: "test: x",
    body: "",
    files: [f("apps/api/src/a.spec.ts")],
  });
  assert.deepEqual(r.errors, []);
});
test("fix/* branch needs the trailer unless lessons changed", () => {
  const files = [f("docs/a.md")];
  assert.equal(
    evaluatePrForm({ ...base, headRef: "fix/b1", headMessage: "fix: b", files }).errors.length,
    1,
  );
  assert.equal(
    evaluatePrForm({
      ...base,
      headRef: "fix/b1",
      headMessage: "fix: b",
      files: [...files, f(".claude/lessons/LESSONS.md")],
    }).errors.length,
    0,
  );
});
test("warns above 400 changed lines, ignoring lockfiles", () => {
  assert.equal(evaluatePrForm({ ...base, files: [f("apps/api/a.ts", 401)] }).warnings.length, 1);
  assert.equal(
    evaluatePrForm({ ...base, files: [f("apps/api/a.ts", 10), f("package-lock.json", 900)] })
      .warnings.length,
    0,
  );
});
test("dependabot is skipped", () => {
  assert.equal(
    evaluatePrForm({
      ...base,
      actor: "dependabot[bot]",
      headMessage: "",
      files: [f("apps/api/a.ts")],
    }).errors.length,
    0,
  );
});
test("run() reads PR data through the injected gh and returns the exit code", () => {
  const out = [];
  const log = { log: (m) => out.push(m), error: (m) => out.push(m) };
  const asked = [];
  const make = (headMessage) => (args) => {
    const u = args[args.length - 1];
    asked.push(u);
    if (u.includes("/files")) return JSON.stringify([[f("apps/api/a.ts")]]);
    if (u === "repos/o/r/commits/abc123")
      return JSON.stringify({ commit: { message: headMessage } });
    return JSON.stringify({
      body: "",
      head: { ref: "feat/x", sha: "abc123" },
      user: { login: "u" },
    });
  };
  const env = { GITHUB_REPOSITORY: "o/r", PR_NUMBER: "1" };
  assert.equal(run({ env, gh: make("feat: x"), log }), 1);
  // the head commit comes from pr.head.sha, never from the PR's commits list
  assert.ok(asked.includes("repos/o/r/commits/abc123"));
  assert.ok(!asked.some((u) => u.includes("/pulls/1/commits")));
  // trailer present, no Design Gate: green with a warning (warn mode)
  assert.equal(run({ env, gh: make("feat: x\n\nBookkeeping-Follow-Up: pending"), log }), 0);
  assert.ok(out.some((m) => /::warning title=pr-form::no Design Gate/.test(m)));
  assert.equal(run({ env: {}, gh: make("x"), log }), 2);
});
test("run(): a merge head is followed down its FIRST parents to the newest non-merge commit (#4727)", () => {
  const out = [];
  const log = { log: (m) => out.push(m), error: (m) => out.push(m) };
  // head m2 (merge) -> m1 (merge) -> c1 (the branch's last real commit); m*'s second parents are master commits.
  const commits = (c1Message) => ({
    m2: {
      commit: { message: "Merge branch 'master' into feat/x" },
      parents: [{ sha: "m1" }, { sha: "x2" }],
    },
    m1: {
      commit: { message: "Merge branch 'master' into feat/x" },
      parents: [{ sha: "c1" }, { sha: "x1" }],
    },
    c1: { commit: { message: c1Message }, parents: [{ sha: "c0" }] },
  });
  const make = (c1Message) => {
    const asked = [];
    const table = commits(c1Message);
    const gh = (args) => {
      const u = args[args.length - 1];
      asked.push(u);
      if (u.includes("/files")) return JSON.stringify([[f("apps/api/a.ts")]]);
      const m = /^repos\/o\/r\/commits\/(\w+)$/.exec(u);
      if (m) return JSON.stringify(table[m[1]]);
      return JSON.stringify({
        body: "## Design Gate\nok",
        head: { ref: "feat/x", sha: "m2" },
        user: { login: "u" },
      });
    };
    return { gh, asked };
  };
  const env = { GITHUB_REPOSITORY: "o/r", PR_NUMBER: "1" };
  const good = make("feat: x\n\nBookkeeping-Follow-Up: pending");
  assert.equal(run({ env, gh: good.gh, log }), 0, out.join("\n"));
  assert.deepEqual(
    good.asked.filter((u) => u.includes("/commits/")),
    ["repos/o/r/commits/m2", "repos/o/r/commits/m1", "repos/o/r/commits/c1"],
    "first parents only, never a master-side second parent",
  );
  assert.equal(run({ env, gh: make("feat: x").gh, log }), 1, "no trailer anywhere: red");
  // a non-merge head is read once, as before
  const plain = make("unused");
  const plainGh = (args) =>
    args[args.length - 1] === "repos/o/r/commits/m2"
      ? JSON.stringify({
          commit: { message: "feat: x\n\nBookkeeping-Follow-Up: pending" },
          parents: [{ sha: "c0" }],
        })
      : plain.gh(args);
  assert.equal(run({ env, gh: plainGh, log }), 0);
});
