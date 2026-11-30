import test from "node:test";
import assert from "node:assert/strict";
import { evaluatePrForm, run } from "./pr-form.mjs";

const f = (filename, additions = 1, deletions = 0) => ({ filename, additions, deletions });
const base = {
  headRef: "feat/x",
  actor: "someone",
  body: "## Design Gate\nok",
  headMessage: "feat: x\n\nBookkeeping-Follow-Up: pending",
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
test("code PR without Design Gate heading fails", () => {
  const r = evaluatePrForm({ ...base, body: "no gate", files: [f("scripts/x.mjs")] });
  assert.match(r.errors.join(), /Design Gate/);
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
  const gh = (args) => {
    const u = args[args.length - 1];
    if (u.includes("/files")) return JSON.stringify([[f("apps/api/a.ts")]]);
    if (u.includes("/commits")) return JSON.stringify([[{ commit: { message: "feat: x" } }]]);
    return JSON.stringify({ body: "", head: { ref: "feat/x" }, user: { login: "u" } });
  };
  assert.equal(run({ env: { GITHUB_REPOSITORY: "o/r", PR_NUMBER: "1" }, gh, log }), 1);
  assert.equal(run({ env: {}, gh, log }), 2);
});
