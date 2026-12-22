import test from "node:test";
import assert from "node:assert/strict";
import { validateBody } from "./validate-body.mjs";

const FENCE = "`".repeat(3);
const block = (rows, fence = "beta-captures") =>
  `intro\n${FENCE}${fence}\n${JSON.stringify(rows)}\n${FENCE}\n`;
const good = [{ name: "a", path: "/x", steps: [{ fill: { label: "L", value: "v" } }] }];
const VOCAB = "is not in the vocabulary (goto, click, fill, select, waitFor, press)";
const refused = (message) => ({ ok: false, message });
const NONE = { ok: true, rows: 0, none: true };

test("a good beta-captures body is ok", () => {
  assert.deepEqual(validateBody(block(good)), { ok: true, rows: 1 });
});
test("a body with no block says so and is ok", () => {
  assert.deepEqual(validateBody("just text"), NONE);
});
const WRONG_FENCE = refused(
  "capture rows are in a ```json/```js fence; the runner reads only ```beta-captures: change the fence tag.",
);
test("rows in a json fence are refused, naming the fence fix", () => {
  assert.deepEqual(validateBody(block(good, "json")), WRONG_FENCE);
});
test("a json example next to a valid block is ok", () => {
  assert.deepEqual(validateBody(block(good) + block(good, "json")), { ok: true, rows: 1 });
});
test("an empty [] block is no block", () => {
  assert.deepEqual(validateBody(block([])), NONE);
});
test("a prose mention of the fence tag is no block", () => {
  assert.deepEqual(validateBody(`No ${FENCE}beta-captures block needed here.`), NONE);
});
test("exact on a waitFor is refused by the runner's own validator", () => {
  const rows = [{ name: "a", path: "/x", steps: [{ waitFor: { text: "t", exact: true } }] }];
  assert.deepEqual(
    validateBody(block(rows)),
    refused(`row a: step {"waitFor":{"text":"t","exact":true}} ${VOCAB}`),
  );
});
test("a fill by role and name is refused", () => {
  const rows = [
    { name: "a", path: "/x", steps: [{ fill: { role: "textbox", name: "N", value: "v" } }] },
  ];
  assert.deepEqual(
    validateBody(block(rows)),
    refused(`row a: step {"fill":{"role":"textbox","name":"N","value":"v"}} ${VOCAB}`),
  );
});
test("an unknown seed token is refused", () => {
  const rows = [{ name: "a", path: "/x/{seed.no.such.key}" }];
  assert.deepEqual(
    validateBody(block(rows)),
    refused("row a: unknown seed token {seed.no.such.key}"),
  );
});
test("W-2541: rows that together miss a beta width are refused, naming it", () => {
  const rows = [{ name: "a", path: "/x", widths: [1440] }];
  assert.deepEqual(
    validateBody(block(rows)),
    refused("beta rows together must cover every width; missing 768/390"),
  );
});
test("W-2541: rows that cover every width between them are ok", () => {
  const rows = [
    { name: "wide", path: "/x", widths: [1440, 768] },
    { name: "phone", path: "/x", widths: [390] },
  ];
  assert.deepEqual(validateBody(block(rows)), { ok: true, rows: 2 });
});
