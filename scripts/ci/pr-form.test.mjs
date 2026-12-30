import test from "node:test";
import assert from "node:assert/strict";
import { evaluatePrForm, run, DESIGN_GATE_MODE, GRAPH_LINE_MODE } from "./pr-form.mjs";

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
// Only the hand-written map counts: the fleet job's generated/ tables and _meta.json are machine-owned.
test("code PR whose only map change is generated/ or _meta.json still needs the trailer", () => {
  for (const mapFile of [
    ".claude/code-map/generated/api/orders.md",
    ".claude/code-map/_meta.json",
  ]) {
    const r = evaluatePrForm({
      ...base,
      headMessage: "feat: x",
      files: [f("apps/api/src/a.ts"), f(mapFile)],
    });
    assert.match(r.errors.join(), /Bookkeeping-Follow-Up/, mapFile);
  }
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
test("run(): the last real commit comes from the compare API (base...head), never a parent walk (#4727, R-677)", () => {
  const out = [];
  const log = { log: (m) => out.push(m), error: (m) => out.push(m) };
  // The compare API lists the head's commits that are not on the base, oldest first. Merges have two parents.
  const make = (ownCommits, headMessage = "Merge branch 'master' into feat/x") => {
    const asked = [];
    const gh = (args) => {
      const u = args[args.length - 1];
      asked.push(u);
      if (u.includes("/files")) return JSON.stringify([[f("apps/api/a.ts")]]);
      if (u === "repos/o/r/commits/m2")
        return JSON.stringify({
          commit: { message: headMessage },
          parents: [{ sha: "m1" }, { sha: "x2" }],
        });
      if (u === "repos/o/r/compare/b0...m2?per_page=100") {
        assert.ok(
          args.includes("--paginate") && args.includes("--slurp"),
          "every page of a long branch",
        );
        return JSON.stringify([{ commits: ownCommits }]);
      }
      if (u === "repos/o/r/pulls/1")
        return JSON.stringify({
          body: "## Design Gate\nok",
          head: { ref: "feat/x", sha: "m2" },
          base: { sha: "b0" },
          user: { login: "u" },
        });
      throw new Error(`unexpected gh call: ${u}`);
    };
    return { gh, asked };
  };
  const real = (message) => ({ commit: { message }, parents: [{ sha: "p" }] });
  const merge = (message) => ({ commit: { message }, parents: [{ sha: "p" }, { sha: "q" }] });
  const env = { GITHUB_REPOSITORY: "o/r", PR_NUMBER: "1" };
  const T = "feat: x\n\nBookkeeping-Follow-Up: pending";

  const good = make([real("feat: older"), real(T), merge("Merge 1"), merge("Merge 2")]);
  assert.equal(run({ env, gh: good.gh, log }), 0, out.join("\n"));
  assert.ok(
    !good.asked.some((u) => /\/commits\/(m1|x2|p|q)$/.test(u)),
    "no parent is ever fetched: the walk could reach master's squash commits",
  );
  // the NEWEST real commit decides: an older trailer does not cover a newer trailer-less commit
  assert.equal(
    run({ env, gh: make([real(T), real("feat: newer, no trailer"), merge("M")]).gh, log }),
    1,
  );
  assert.equal(
    run({ env, gh: make([real("feat: x"), merge("M")]).gh, log }),
    1,
    "no trailer anywhere: red",
  );
  // nothing but merges on the branch: the head's own message decides
  assert.equal(run({ env, gh: make([merge("M")]).gh, log }), 1);
  assert.equal(
    run({ env, gh: make([merge(T)], T).gh, log }),
    0,
    "a hand-written trailer on the merge head",
  );
  // a non-merge head is its own last real commit
  assert.equal(run({ env, gh: make([real(T)], T).gh, log }), 0);
});

// ---- W-1955: Design Gate enforced for money and screens; graph line for exported-symbol changes.
const withPatch = (filename, patch) => ({ ...f(filename), patch });
const noGate = {
  ...base,
  body: "no gate here",
  headMessage: "feat: x\n\nBookkeeping-Follow-Up: pending",
};

test("W-1955: a money PR or a screen PR with no Design Gate is an ERROR; other code stays a warning", () => {
  assert.equal(DESIGN_GATE_MODE, "warn", "the global mode is unchanged");
  for (const file of [
    "apps/api/src/invoices/invoices.service.ts",
    "apps/api/src/orders/orders.service.ts",
    "apps/api/src/returns/r.ts",
    "apps/api/src/collections/c.ts",
    "apps/api/src/gateways/g.ts",
    "apps/api/src/promotions/p.ts",
    "apps/api/src/sales-agents/s.ts",
    "packages/pricing/src/line.ts",
    "apps/web/app/orders/page.tsx",
    "apps/mobile/components/Row.tsx",
  ]) {
    const r = evaluatePrForm({ ...noGate, files: [f(file)] });
    assert.equal(r.errors.length, 1, file);
    assert.match(r.errors[0], /no Design Gate/, file);
  }
  const other = evaluatePrForm({ ...noGate, files: [f("apps/api/src/units/units.service.ts")] });
  assert.deepEqual(other.errors, []);
  assert.match(other.warnings[0], /no Design Gate/);
  // a test file in a money folder is not a money PR
  const spec = evaluatePrForm({ ...noGate, files: [f("apps/api/src/invoices/a.spec.ts")] });
  assert.deepEqual(spec.errors, []);
});

test("W-1955: a money PR with a valid Design Gate passes; an invalid body gate is an error for it", () => {
  const ok = evaluatePrForm({ ...base, files: [f("apps/api/src/invoices/a.ts")] });
  assert.deepEqual(ok.errors, []);
  const bad = evaluatePrForm({
    ...base,
    checkGate: () => ["[missing] G8"],
    files: [f("apps/web/app/a.tsx")],
  });
  assert.match(bad.errors.join(), /fails check-gate\.mjs/);
});

test("W-1955: a docs-only PR is untouched by the gate and the graph line", () => {
  const r = evaluatePrForm({
    ...noGate,
    headMessage: "docs: x",
    files: [withPatch("docs/a.md", "+export function x() {}"), f(".claude/code-map/a.md")],
  });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.warnings, []);
});

test("W-1955: an exported-symbol change with no graph line warns now; a graph line or miss clears it", () => {
  assert.equal(GRAPH_LINE_MODE, "warn", "warn until the dated flip (TODO 2026-12-12)");
  const files = [
    withPatch("apps/api/src/units/u.ts", "@@\n-export function a() {}\n+export function b() {}"),
  ];
  const r = evaluatePrForm({ ...base, files });
  assert.deepEqual(r.errors, []);
  assert.match(r.warnings.join(), /no graph line/);
  for (const line of [
    "graph@efc1d8e9cb radius b: none",
    "graph miss: new symbol, graph predates it",
  ]) {
    const ok = evaluatePrForm({ ...base, body: `## Design Gate\nok\n${line}`, files });
    assert.deepEqual(ok.warnings, [], line);
  }
  const err = evaluatePrForm({ ...base, graphLineMode: "error", files });
  assert.match(err.errors.join(), /no graph line/, "the flip makes it an error");
  const inner = evaluatePrForm({
    ...base,
    files: [withPatch("apps/api/src/units/u.ts", "+  const x = 1;\n+  // export function z")],
  });
  assert.deepEqual(inner.warnings, [], "a non-export line is not an export change");
  const script = evaluatePrForm({
    ...base,
    files: [withPatch("scripts/a.mjs", "+export function s() {}")],
  });
  assert.deepEqual(script.warnings, [], "scripts/ is outside apps/ and packages/");
});

// ---- W-2038: an item id in the title must be in the body.
const titled = (title, body = "") => ({
  ...base,
  title,
  body: `## Design Gate\nok\n${body}`,
  files: [f("docs/a.md")],
});

test("W-2038: a title id the body lacks warns for now, and is named", () => {
  const r = evaluatePrForm(titled("fix(web): x (W-12, B1424)", "cures W-123 and B1424"));
  assert.deepEqual(r.errors, []);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /title names W-12 but the body does not/);
});

test("W-2038: ids all in the body, or no id in the title, pass", () => {
  assert.deepEqual(evaluatePrForm(titled("fix: x (W-12, B1424)", "W-12; B1424.")).warnings, []);
  assert.deepEqual(evaluatePrForm(titled("feat: a B2B price list")).warnings, []);
});

test("W-2038: the error mode refuses it; a Dependabot PR is never read", () => {
  const bad = titled("fix: x (I-191)");
  assert.match(evaluatePrForm({ ...bad, titleIdMode: "error" }).errors.join(), /I-191/);
  const bot = evaluatePrForm({ ...bad, titleIdMode: "error", actor: "dependabot[bot]" });
  assert.deepEqual(bot.errors, []);
});

test("W-2038: run() reads the PR's title", () => {
  const out = [];
  const log = { log: (m) => out.push(m), error: (m) => out.push(m) };
  const gh = (args) => {
    const u = args[args.length - 1];
    if (u.includes("/files")) return JSON.stringify([[f("docs/a.md")]]);
    if (u === "repos/o/r/commits/h") return JSON.stringify({ commit: { message: "docs: x" } });
    return JSON.stringify({ title: "docs: x (W-77)", body: "", head: { ref: "d", sha: "h" } });
  };
  assert.equal(run({ env: { GITHUB_REPOSITORY: "o/r", PR_NUMBER: "1" }, gh, log }), 0);
  assert.ok(out.some((m) => /::warning title=pr-form::the PR title names W-77/.test(m)));
});
