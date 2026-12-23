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
test("waitFor accepts exactly {text} or {role,name}; any other shape is refused", () => {
  const v = (w) => validateRows([{ name: "w", path: "/x", steps: [{ waitFor: w }] }], SEED);
  assert.doesNotThrow(() => v({ text: "Hi" }));
  assert.doesNotThrow(() => v({ role: "dialog", name: "Edit" }));
  for (const bad of [
    { role: "dialog" },
    { name: "Edit" },
    { text: "Hi", role: "dialog", name: "Edit" },
    { text: "Hi", exact: true },
    { role: "dialog", name: "Edit", extra: 1 },
    { text: 5 },
    {},
  ])
    assert.throws(() => v(bad), /w/, JSON.stringify(bad));
});

test("W-1816: a row's login must name a known beta login; the row keeps it", () => {
  const ok = validateRows([{ name: "pd", path: "/dashboard", login: "pastdue" }], SEED);
  assert.equal(ok[0].login, "pastdue");
  assert.equal(validateRows([{ name: "plain", path: "/x" }], SEED)[0].login, undefined);
  assert.throws(
    () => validateRows([{ name: "bad", path: "/x", login: "acme-live" }], SEED),
    /row bad: unknown login "acme-live"/,
  );
  assert.throws(() => validateRows([{ name: "num", path: "/x", login: 7 }], SEED), /row num/);
});

const E = { method: "GET", path: "/api/v1/products/barcode/", status: 404 };
const ex = (expect) => () => validateRows([{ name: "exp", path: "/x", expect }], SEED);
test("expect: a valid declaration passes and is kept on the row", () => {
  assert.deepEqual(ex([E])()[0].expect, [E]);
  assert.doesNotThrow(ex([E, { ...E, method: "POST", status: 500 }, { ...E, status: 400 }]));
});
test("expect: every malformed declaration is refused with the row name", () => {
  for (const bad of [
    "GET",
    { ...E },
    [{ path: E.path, status: 404 }],
    [{ method: "GET", status: 404 }],
    [{ method: "GET", path: E.path }],
    [{ ...E, status: 399 }],
    [{ ...E, status: 600 }],
    [{ ...E, status: 404.5 }],
    [{ ...E, status: "404" }],
    [{ ...E, method: "HEAD" }],
    [{ ...E, path: "api/v1" }],
    [E, E, E, E],
  ])
    assert.throws(ex(bad), /row exp/, JSON.stringify(bad));
});
test("select needs a non-empty label and a non-empty string value", () => {
  const v = (s) => validateRows([{ name: "s", path: "/x", steps: [{ select: s }] }], SEED);
  assert.doesNotThrow(() => v({ label: "Status", value: "paid" }));
  assert.doesNotThrow(() => v({ label: "Status", value: "Paid", exact: true }));
  for (const bad of [
    { value: "paid" },
    { label: "", value: "paid" },
    { label: "Status" },
    { label: "Status", value: "" },
    { label: "Status", value: 3 },
    "paid",
  ])
    assert.throws(() => v(bad), /not in the vocabulary/);
});

test("W-2348: a persona login is accepted; an unknown one names the known personas", () => {
  const ok = validateRows([{ name: "po", path: "/x", login: "pricingOff" }], SEED);
  assert.equal(ok[0].login, "pricingOff");
  assert.throws(
    () => validateRows([{ name: "bad", path: "/x", login: "nobody" }], SEED),
    /row bad: unknown login "nobody" \(pastdue, carrierOnly, invoiceLed, pricingOff, financeOff, platformAdmin\)/,
  );
});

test("W-2353: the finance-off persona login is accepted", () => {
  const ok = validateRows([{ name: "fo", path: "/x", login: "financeOff" }], SEED);
  assert.equal(ok[0].login, "financeOff");
});

test("W-2541: widths defaults to every beta width and a row's own list is kept", () => {
  const v = (extra) => validateRows([{ name: "w", path: "/x", ...extra }], SEED)[0].widths;
  assert.deepEqual(v({}), [1440, 768, 390]);
  assert.deepEqual(v({ widths: [390] }), [390]);
  assert.deepEqual(v({ widths: [768, 1440] }), [768, 1440]);
});
test("W-2541: a bad widths value is refused with the row name", () => {
  for (const widths of [[], [1024], [390, 390], "390", null, [390, "768"], {}])
    assert.throws(
      () => validateRows([{ name: "w", path: "/x", widths }], SEED),
      { message: "row w: widths must be a non-empty list of 1440/768/390" },
      JSON.stringify(widths),
    );
});
