import test from "node:test";
import assert from "node:assert/strict";
import { evaluateBetaBody } from "./pr-form.mjs";

const f = (filename) => ({ filename });
const FENCE = "`".repeat(3);
const rows = (r) => `${FENCE}beta-captures\n${JSON.stringify(r)}\n${FENCE}`;
const good = rows([{ name: "a", path: "/x" }]);
const bad = rows([{ name: "a", path: "/x", steps: [{ waitFor: { text: "t", exact: true } }] }]);

test("an invalid beta-captures block is an error, whatever the files", () => {
  const r = evaluateBetaBody({ files: [f("apps/api/src/a.ts")], body: bad });
  assert.equal(r.length, 1);
  assert.match(r[0], /beta-captures/);
});
test("a screen PR with no block is an error", () => {
  const r = evaluateBetaBody({ files: [f("apps/web/app/orders/page.tsx")], body: "no block" });
  assert.equal(r.length, 1);
  assert.match(r[0], /beta-captures/);
});
test("a screen PR with a valid block passes", () => {
  assert.deepEqual(evaluateBetaBody({ files: [f("apps/web/app/a.tsx")], body: good }), []);
});
test("a screen test file alone is not a screen PR", () => {
  assert.deepEqual(evaluateBetaBody({ files: [f("apps/web/app/a.test.tsx")], body: "x" }), []);
});
test("a non-screen PR with no block passes", () => {
  assert.deepEqual(evaluateBetaBody({ files: [f("apps/api/src/a.ts")], body: "x" }), []);
});
