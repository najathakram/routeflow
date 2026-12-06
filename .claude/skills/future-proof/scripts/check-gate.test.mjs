// Tests for check-gate.mjs Guard 1 (reuse first): the Area sweep must carry a "what we already have"
// inventory. Run: node --test .claude/skills/future-proof/scripts/check-gate.test.mjs
// fill / fillReal / templateBlock come from check-gate.mjs itself, so the test cannot drift from the
// checker's own self-test (lesson L-206).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fill, fillReal, templateBlock } from "./check-gate.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "check-gate.mjs");

function run(text) {
  const r = spawnSync(process.execPath, [SCRIPT, "-"], { input: text, encoding: "utf8" });
  return { code: r.status, out: r.stdout };
}

// Swap the Area sweep reuse rows. Full keeps them as bullets under the table; Lite is one line.
const FULL_ROWS = /^- (Exists|Industry|none):.*\n/gm;
const LITE_LINE = /^- Area sweep:.*$/m;
const withRows = (form, text, rows, prose = "ran the queries") =>
  form === "full"
    ? text
        .replace(FULL_ROWS, "")
        .replace(/^(- Chunk:).*\n/m, `$1 ${prose}\n${rows.map((r) => `- ${r}`).join("\n")}\n`)
    : text.replace(LITE_LINE, `- Area sweep: ${prose}; ${rows.join("; ")}`);

const EXISTS = "Exists: apps/api/src/billing/addon-gate-registry.ts:12";
const INDUSTRY = "Industry: Google design-doc alternatives considered section";
const NONE = "none: grep reuse engine -> 0 hits";

for (const form of ["full", "lite"]) {
  const base = fillReal(templateBlock(form));
  const pass = (rows, prose) => run(withRows(form, base, rows, prose));

  test(`${form}: a lazy "x" fill of the template fails`, () => {
    const r = run(fill(templateBlock(form)));
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /path:line|Industry/);
  });

  test(`${form}: a valid Area sweep passes`, () => {
    const r = pass([EXISTS, INDUSTRY]);
    assert.equal(r.code, 0, r.out);
  });

  test(`${form}: an Exists row with no path:line fails`, () => {
    const r = pass(["Exists: the billing helper", INDUSTRY]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /path:line/);
  });

  test(`${form}: a path:line in the prose or the Chunk line does not count`, () => {
    const r = pass(["Exists: the billing helper", INDUSTRY], "see apps/api/src/a.ts:12 and 3:4");
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /path:line/);
  });

  test(`${form}: no Industry row fails`, () => {
    const r = pass([EXISTS]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /Industry/);
  });

  for (const bad of ["", "x", "none", "N/A", "n/a.", "TBD", "todo", "?", "abc", "- - -"]) {
    test(`${form}: Industry value "${bad}" does not name a source`, () => {
      const r = pass([EXISTS, `Industry: ${bad}`]);
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, /Industry/);
    });
  }

  test(`${form}: "none: grep <words> -> 0 hits" replaces Exists but never Industry`, () => {
    assert.equal(pass([NONE, INDUSTRY]).code, 0);
    const r = pass([NONE]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /Industry/);
  });

  test(`${form}: graph.mjs is accepted as the none command`, () => {
    const r = pass(["none: node scripts/graph.mjs radius Foo -> 0 hits", INDUSTRY]);
    assert.equal(r.code, 0, r.out);
  });

  for (const bad of ["none: grep -> 0 hits", "none: nothing similar", "none: grep foo -> 3 hits"]) {
    test(`${form}: "${bad}" is not a valid none line`, () => {
      const r = pass([bad, INDUSTRY]);
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, /path:line/);
    });
  }

  test(`${form}: none does not rescue an Exists row without a path:line`, () => {
    const r = pass(["Exists: the billing helper", NONE, INDUSTRY]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /path:line/);
  });

  test(`${form}: placeholders still fail`, () => {
    const r = pass([EXISTS, "Industry: <named source>"]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /placeholder/);
  });
}

test("the unfilled shipped Full and Lite templates still fail on placeholders only", () => {
  for (const form of ["full", "lite"]) {
    const r = run(templateBlock(form));
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.out, /\[missing\]|\[invalid\]/);
  }
});

test("the shipped templates do not carry the none example inside the pasted block", () => {
  for (const form of ["full", "lite"]) assert.doesNotMatch(templateBlock(form), /none: grep/i);
});

test("Hotfix form is untouched: no Industry or path:line needed", () => {
  assert.equal(run(fillReal(templateBlock("hotfix"))).code, 0);
});

test("--self-test still passes", () => {
  const r = spawnSync(process.execPath, [SCRIPT, "--self-test"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout);
});
