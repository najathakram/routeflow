// Tests for check-gate.mjs Guard 1 (reuse first): the Area sweep must carry a "what we already have"
// inventory. Run: node --test .claude/skills/future-proof/scripts/check-gate.test.mjs
// CHECK_GATE_SCRIPT overrides the script under test (used to prove the tests fail on the old script).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const SCRIPT = process.env.CHECK_GATE_SCRIPT ?? join(here, "check-gate.mjs");
const TEMPLATE = join(dirname(SCRIPT), "..", "references", "GATE-TEMPLATE.md");

function block(name) {
  const t = readFileSync(TEMPLATE, "utf8").replace(/\r\n?/g, "\n");
  const m = t.match(new RegExp(`<!-- gate:${name} -->\\n([\\s\\S]*?)<!-- /gate:${name} -->`));
  return m[1]
    .split("\n")
    .filter((l) => !/^\s*```/.test(l))
    .join("\n");
}

// What a careless but complete author would paste: every placeholder filled.
const fill = (b) =>
  b
    .replace(/<YYYY-MM-DD>/g, "2026-10-08")
    .replace(/<sha>/g, "1bf58be42")
    .replace(/<mark>/g, "LATER")
    .replace(/<size>/g, "S")
    .replace(/<path:line[^<>]*>/g, "apps/api/src/x.ts:1")
    .replace(/<named source[^<>]*>/g, "Google design-doc alternatives considered")
    .replace(/<[A-Za-z][^<>\n]*>/g, "x");

function run(text) {
  const r = spawnSync(process.execPath, [SCRIPT, "-"], { input: text, encoding: "utf8" });
  return { code: r.status, out: r.stdout };
}

// Swap the Area sweep reuse rows. Full keeps them as bullets under the table; Lite is one line.
const FULL_ROWS = /^- (Exists|Industry|none):.*\n/gm;
const LITE_LINE = /^- Area sweep:.*$/m;
const withRows = (form, text, rows) =>
  form === "full"
    ? text.replace(FULL_ROWS, "").replace(/^(- Chunk:.*\n)/m, `$1${rows.join("\n")}\n`)
    : text.replace(LITE_LINE, `- Area sweep: ran the queries; ${rows.join("; ")}`);

const EXISTS = "Exists: apps/api/src/billing/addon-gate-registry.ts:12";
const INDUSTRY = "Industry: Google design-doc alternatives considered section";
const NONE = "none: grep reuse engine -> 0 hits";

for (const form of ["full", "lite"]) {
  const base = fill(block(form));
  const pass = (rows) =>
    withRows(
      form,
      base,
      rows.map((r) => (form === "full" ? `- ${r}` : r)),
    );

  test(`${form}: a valid Area sweep passes`, () => {
    const r = run(pass([EXISTS, INDUSTRY]));
    assert.equal(r.code, 0, r.out);
  });

  test(`${form}: no path:line fails`, () => {
    const r = run(pass(["Exists: the billing helper", INDUSTRY]));
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /path:line/);
  });

  test(`${form}: no Industry row fails`, () => {
    const r = run(pass([EXISTS]));
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /Industry/);
  });

  test(`${form}: "none: grep ... -> 0 hits" passes on its own`, () => {
    const r = run(pass([NONE]));
    assert.equal(r.code, 0, r.out);
  });

  test(`${form}: a none line without the command and zero hits does not count`, () => {
    const r = run(pass(["none: nothing similar"]));
    assert.equal(r.code, 1, r.out);
  });

  test(`${form}: placeholders still fail`, () => {
    const r = run(pass([EXISTS, "Industry: <named source>"]));
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /placeholder/);
  });
}

test("the unfilled shipped Full and Lite templates still fail on placeholders only", () => {
  for (const form of ["full", "lite"]) {
    const r = run(block(form));
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.out, /\[missing\]|\[invalid\]/);
  }
});

test("Hotfix form is untouched: no Industry or path:line needed", () => {
  assert.equal(run(fill(block("hotfix"))).code, 0);
});

test("--self-test still passes", () => {
  const r = spawnSync(process.execPath, [SCRIPT, "--self-test"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout);
});
