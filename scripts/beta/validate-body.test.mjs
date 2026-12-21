import test from "node:test";
import assert from "node:assert/strict";
import { validateBody } from "./validate-body.mjs";

const FENCE = "`".repeat(3);
const block = (rows, fence = "beta-captures") =>
  `intro\n${FENCE}${fence}\n${JSON.stringify(rows)}\n${FENCE}\n`;
const good = [{ name: "a", path: "/x", steps: [{ fill: { label: "L", value: "v" } }] }];

test("a good beta-captures body is ok", () => {
  assert.deepEqual(validateBody(block(good)), { ok: true, rows: 1 });
});
test("a body with no block says so and is ok", () => {
  assert.deepEqual(validateBody("just text"), { ok: true, rows: 0, none: true });
});
test("rows in a json fence are refused, naming the fence fix", () => {
  const r = validateBody(block(good, "json"));
  assert.equal(r.ok, false);
  assert.match(r.message, /beta-captures/);
});
test("exact on a waitFor is refused by the runner's own validator", () => {
  const rows = [{ name: "a", path: "/x", steps: [{ waitFor: { text: "t", exact: true } }] }];
  const r = validateBody(block(rows));
  assert.equal(r.ok, false);
  assert.match(r.message, /not in the vocabulary/);
});
test("a fill by role and name is refused", () => {
  const rows = [
    { name: "a", path: "/x", steps: [{ fill: { role: "textbox", name: "N", value: "v" } }] },
  ];
  assert.equal(validateBody(block(rows)).ok, false);
});
test("an unknown seed token is refused", () => {
  const rows = [{ name: "a", path: "/x/{seed.no.such.key}" }];
  const r = validateBody(block(rows));
  assert.equal(r.ok, false);
  assert.match(r.message, /unknown seed token/);
});
