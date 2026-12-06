// pr-form-gate.test.mjs (C4): a code PR's Design Gate block is validated by the future-proof
// checker (.claude/skills/future-proof/scripts/check-gate.mjs), the same check reviewers run on the
// PR body. Last 7 days of FAIL verdicts on #4608: R-404, R-406, R-409 (no block) and R-407 (G8 line
// invalid). pr-form only looked for the heading, so an invalid block went green.
import test from "node:test";
import assert from "node:assert/strict";
import { evaluatePrForm, checkGateBody } from "./pr-form.mjs";

const f = (filename) => ({ filename, additions: 1, deletions: 0 });
const LITE = [
  "## Design Gate (Lite) — C4 · 2026-11-30 · base 066cd99504",
  "- G1 Fit: pr-form check; scripts/ci/pr-form.mjs:58 reads the body heading only",
  "- Area sweep: board FAILs for 7 days; none deferred; Exists: scripts/ci/pr-form.mjs:58; Industry: Google design-doc alternatives considered",
  "- G2 Variation: none, CI only",
  "- G3 Replace-later: no conflict",
  "- G4 Class: one checker, check-gate.mjs; red: an invalid G8 passes today, fails after",
  "- G5 Data & time: schema none",
  "- G6 Scale: n/a, one PR body",
  "- G7 UX: n/a for non-UI work",
  "- G8 Change: DESIGN_GATE_MODE; future: block on the gate → XS",
  "- G9 Cost: reuse the checker, no second copy",
  "- G10 Owner questions: none",
].join("\n");
const base = {
  headRef: "feat/x",
  actor: "someone",
  headMessage: "feat: x\n\nBookkeeping-Follow-Up: pending",
  files: [f("apps/api/src/a.ts")],
};

test("the real checker: a filled Lite gate passes", () => {
  assert.deepEqual(checkGateBody(`Summary\n\n${LITE}\n`), []);
});

test("the real checker: R-407's G8 line (no size after the arrow) is reported", () => {
  const bad = LITE.replace("→ XS", "→ later");
  assert.deepEqual(checkGateBody(bad), [
    '[invalid] G8: add "future: the requirement → XS, S, M or L"',
  ]);
});

test("the real checker: a heading without its form, and a pasted template, are reported", () => {
  assert.match(checkGateBody("## Design Gate\nok").join(), /must name the form/);
  assert.ok(checkGateBody("## Design Gate (Lite) — <id>\n- G1 Fit: <x>").length > 0);
});

test("an invalid body gate is a finding at the gate mode (warn now, error after the flip)", () => {
  const body = LITE.replace("→ XS", "→ later");
  const warn = evaluatePrForm({ ...base, body });
  assert.deepEqual(warn.errors, []);
  assert.match(warn.warnings.join(), /Design Gate fails check-gate\.mjs.*G8/);
  const err = evaluatePrForm({ ...base, body, designGateMode: "error" });
  assert.match(err.errors.join(), /Design Gate fails check-gate\.mjs.*G8/);
  assert.deepEqual(err.warnings, []);
});

test("a valid body gate gives no gate finding; a docs-only PR is not checked", () => {
  const ok = evaluatePrForm({ ...base, body: LITE, designGateMode: "error" });
  assert.deepEqual([ok.errors, ok.warnings], [[], []]);
  let called = false;
  const docs = evaluatePrForm({
    ...base,
    body: "## Design Gate\nbroken",
    files: [f("docs/a.md")],
    designGateMode: "error",
    checkGate: () => ((called = true), ["x"]),
  });
  assert.deepEqual([docs.errors, docs.warnings, called], [[], [], false]);
});

test("a gate only in the head commit body is still accepted (stop.mjs Gate 6 rule); the PR body is not validated then", () => {
  let called = false;
  const r = evaluatePrForm({
    ...base,
    body: "no gate here",
    headMessage: "feat: x\n\nDesign-Gate: local-assets/specs/a.md\nBookkeeping-Follow-Up: pending",
    designGateMode: "error",
    checkGate: () => ((called = true), ["x"]),
  });
  assert.deepEqual([r.errors, called], [[], false]);
});

test("a checker that cannot run is an error in every mode, never a silent pass", () => {
  const r = evaluatePrForm({
    ...base,
    body: LITE,
    checkGate: () => {
      throw new Error("spawn node ENOENT");
    },
  });
  assert.match(r.errors.join(), /could not run check-gate\.mjs: spawn node ENOENT/);
});

test("lead's ruling (warn): a missing block and an invalid G8 each warn; a valid block gives nothing", () => {
  const missing = evaluatePrForm({ ...base, body: "Summary only" });
  assert.deepEqual(missing.errors, []);
  assert.equal(missing.warnings.length, 1);
  assert.match(missing.warnings[0], /no Design Gate/);
  const g8 = evaluatePrForm({ ...base, body: LITE.replace("→ XS", "→ later") });
  assert.deepEqual(g8.errors, []);
  assert.equal(g8.warnings.length, 1);
  assert.match(g8.warnings[0], /G8/);
  assert.deepEqual(evaluatePrForm({ ...base, body: LITE }), { errors: [], warnings: [] });
});
