import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { evaluateBetaBody, run } from "./pr-form.mjs";

const f = (filename) => ({ filename });
const FENCE = "`".repeat(3);
const rows = (r) => `${FENCE}beta-captures\n${JSON.stringify(r)}\n${FENCE}`;
const good = rows([{ name: "a", path: "/x" }]);
const bad = rows([{ name: "a", path: "/x", steps: [{ waitFor: { text: "t", exact: true } }] }]);
const INVALID =
  'the PR body\'s beta-captures block fails the runner\'s validator: row a: step {"waitFor":{"text":"t","exact":true}} is not in the vocabulary (goto, click, fill, select, waitFor, press)';
const NEEDS =
  "a screen PR needs a ```beta-captures block in the body (see scripts/beta/README.md; check it with node scripts/beta/validate-body.mjs <body file>).";
const PAGE = "apps/web/app/orders/page.tsx";
const beta = (file, body) => evaluateBetaBody({ files: [f(file)], body });

test("an invalid beta-captures block is an error, whatever the files", () => {
  assert.deepEqual(beta("apps/api/src/a.ts", bad), [INVALID]);
});
test("a screen PR with no block is an error", () => {
  assert.deepEqual(beta(PAGE, "no block"), [NEEDS]);
});
test("an empty [] block is no block", () => {
  assert.deepEqual(beta(PAGE, rows([])), [NEEDS]);
});
test("a prose mention of the fence tag is no block", () => {
  assert.deepEqual(beta(PAGE, `No ${FENCE}beta-captures block needed here.`), [NEEDS]);
});
test("a screen PR with a valid block passes", () => {
  assert.deepEqual(beta("apps/web/app/a.tsx", good), []);
});
// The runner's UI_GLOBS decide, test files included.
test("a test file under apps/web/app is a screen PR, as the runner queues it", () => {
  assert.deepEqual(beta("apps/web/app/a.test.tsx", "x"), [NEEDS]);
});
test("a mobile-only PR needs no block", () => {
  assert.deepEqual(beta("apps/mobile/app/(tabs)/index.tsx", "x"), []);
});
test("a packages/ui PR needs a block", () => {
  assert.deepEqual(beta("packages/ui/src/button.tsx", "x"), [NEEDS]);
});
test("a CSS-only PR needs a block", () => {
  assert.deepEqual(beta("apps/web/app/globals.css", "x"), [NEEDS]);
});
test("a non-screen PR with no block passes", () => {
  assert.deepEqual(beta("apps/api/src/a.ts", "x"), []);
});

test("run() escapes messages for workflow-command output", () => {
  const out = [];
  const log = { log: (m) => out.push(m), error: (m) => out.push(m) };
  const gh = (args) => {
    const u = args[args.length - 1];
    if (u.includes("/files")) return JSON.stringify([[f("docs/a.md")]]);
    if (u.includes("/commits/")) return JSON.stringify({ commit: { message: "docs: x" } });
    return JSON.stringify({
      body: rows([{ name: "a\r\nb 100%", path: "nope" }]),
      head: { ref: "docs/x", sha: "abc123" },
      user: { login: "u" },
    });
  };
  assert.equal(run({ env: { GITHUB_REPOSITORY: "o/r", PR_NUMBER: "1" }, gh, log }), 1);
  assert.deepEqual(out, [
    "::error title=pr-form::the PR body's beta-captures block fails the runner's validator: row a%0D%0Ab 100%25: path must start with /",
  ]);
});

const workflow = (file) =>
  readFileSync(new URL(`../../.github/workflows/${file}`, import.meta.url), "utf8");
const types = (text) => /^ {4}types: \[([^\]]*)\]/m.exec(text)[1].split(", ");

// A job skipped by `if:` reports success, so it would replace a red result: new-clones has its own workflow.
test("pr-form re-runs on a body edit; new-clones is never skipped or cancelled by one", () => {
  assert.ok(types(workflow("pr-form.yml")).includes("edited"));
  assert.doesNotMatch(workflow("pr-form.yml"), /^ {2}new-clones:/m);
  const clones = workflow("new-clones.yml");
  assert.deepEqual(types(clones), ["opened", "synchronize", "reopened", "ready_for_review"]);
  assert.match(clones, /^ {2}new-clones:\n {4}name: new-clones$/m);
  assert.doesNotMatch(clones, /^ {4}if:/m);
});
