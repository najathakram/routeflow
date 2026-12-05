import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRows, validateRows } from "./rows.mjs";

const body = (rows) => "intro\n```beta-captures\n" + JSON.stringify(rows) + "\n```\n";
const SEED = { "invoice.issued": "inv-1" };

test("13 vocabulary: eval and unknown tokens are refused with the row name", () => {
  const bad = parseRows(body([{ name: "evil", path: "/x", steps: [{ eval: "1" }] }]));
  assert.throws(() => validateRows(bad, SEED), /evil/);
  const tok = parseRows(body([{ name: "tok", path: "/invoices/{seed.nope}", steps: [] }]));
  assert.throws(() => validateRows(tok, SEED), /tok/);
});
test("a good row resolves its path tokens; no block means no rows", () => {
  const good = validateRows(
    parseRows(
      body([
        {
          name: "ok",
          path: "/invoices/{seed.invoice.issued}/edit",
          steps: [{ click: { role: "button", name: "Go" } }, { waitFor: { text: "Hi" } }],
        },
      ]),
    ),
    SEED,
  );
  assert.equal(good[0].path, "/invoices/inv-1/edit");
  assert.equal(good[0].surface, "web");
  assert.deepEqual(parseRows("no block here"), []);
});
