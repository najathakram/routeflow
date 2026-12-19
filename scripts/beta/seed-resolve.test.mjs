import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveSeedIds, neededKeys } from "./seed-resolve.mjs";
import { substitutePath } from "./rows.mjs";

const MAP = JSON.parse(
  readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "seed-map.json"), "utf8"),
);
const cfg = { api: "http://localhost:3000", slug: "e2e-routeflow", user: "u", pass: "p" };

const fakeFetch =
  (rowsByPath, calls = []) =>
  async (url, init = {}) => {
    calls.push({ url, init });
    const u = new URL(url);
    if (u.pathname.endsWith("/auth/login"))
      return { ok: true, json: async () => ({ accessToken: "tok" }) };
    const rows = rowsByPath[u.pathname.replace("/api/v1", "")];
    return { ok: true, json: async () => ({ data: rows ?? [] }) };
  };

test("seed-map.json: every entry names a path, a search value and the field it must match", () => {
  for (const [k, v] of Object.entries(MAP)) {
    assert.match(k, /^[a-z][A-Za-z]*\.[a-z][A-Za-z]*$/);
    assert.ok(v.path.startsWith("/") && v.search && v.field, k);
  }
});
test("ids resolve through the API, signed in as the test user, for the needed keys only", async () => {
  const calls = [];
  const f = fakeFetch(
    {
      "/invoices": [
        { id: "inv-9", invoiceNumber: "E2E-FIX-INV-001" },
        { id: "x", invoiceNumber: "OTHER" },
      ],
    },
    calls,
  );
  const ids = await resolveSeedIds(MAP, ["invoice.fixture"], cfg, f);
  assert.deepEqual(ids, { "invoice.fixture": "inv-9" });
  assert.equal(calls.length, 2); // login + one list, nothing for customers or products
  const list = calls[1];
  assert.equal(list.init.headers.authorization, "Bearer tok");
  assert.equal(list.init.headers["x-tenant-slug"], "e2e-routeflow");
  assert.match(list.url, /search=E2E-FIX-INV-001/);
});
test("a key that does not resolve fails loud and names the key", async () => {
  await assert.rejects(
    resolveSeedIds(
      MAP,
      ["invoice.fixture"],
      cfg,
      fakeFetch({ "/invoices": [{ id: "x", invoiceNumber: "OTHER" }] }),
    ),
    /invoice\.fixture/,
  );
  await assert.rejects(resolveSeedIds(MAP, ["nope.key"], cfg, fakeFetch({})), /nope\.key/);
});
test("a non-local API or a non-test tenant is refused before any request", async () => {
  let n = 0;
  const f = async () => {
    n++;
    return { ok: true, json: async () => ({}) };
  };
  await assert.rejects(
    resolveSeedIds(MAP, ["invoice.fixture"], { ...cfg, api: "https://api.example.com" }, f),
    /localhost/,
  );
  await assert.rejects(
    resolveSeedIds(MAP, ["invoice.fixture"], { ...cfg, slug: "acme-live" }, f),
    /acme-live/,
  );
  assert.equal(n, 0);
});
test("neededKeys reads the tokens rows use; substitutePath fills them and names a missing one", () => {
  const rows = [
    { name: "a", path: "/invoices/{seed.invoice.fixture}/edit" },
    { name: "b", path: "/x" },
  ];
  assert.deepEqual(neededKeys(rows), ["invoice.fixture"]);
  assert.equal(
    substitutePath("/invoices/{seed.invoice.fixture}/edit", { "invoice.fixture": "inv-9" }),
    "/invoices/inv-9/edit",
  );
  assert.throws(() => substitutePath("/i/{seed.invoice.fixture}", {}), /invoice\.fixture/);
});
test("purchaseOrder.receivable resolves by poNumber from the inventory list, sending no search param", async () => {
  const calls = [];
  const f = fakeFetch(
    {
      "/inventory/purchase-orders": [
        { id: "po-x", poNumber: "PO-0001" },
        { id: "po-7", poNumber: "E2E-FIX-PO-001" },
      ],
    },
    calls,
  );
  const ids = await resolveSeedIds(MAP, ["purchaseOrder.receivable"], cfg, f);
  assert.deepEqual(ids, { "purchaseOrder.receivable": "po-7" });
  assert.doesNotMatch(calls[1].url, /search=/);
  await assert.rejects(
    resolveSeedIds(
      MAP,
      ["purchaseOrder.receivable"],
      cfg,
      fakeFetch({ "/inventory/purchase-orders": [{ id: "x", poNumber: "PO-0001" }] }),
    ),
    /purchaseOrder\.receivable/,
  );
  assert.equal(
    substitutePath("/purchase-orders/{seed.purchaseOrder.receivable}/receive", ids),
    "/purchase-orders/po-7/receive",
  );
});

test("W-1816 state fixtures: each new key resolves by its fixed number and that number is seeded by e2e-seed.js", async () => {
  const seedSrc = readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "../../apps/api/scripts/e2e-seed.js"),
    "utf8",
  );
  const want = {
    "order.deliveredLine": ["/orders", "E2E-FIX-ORD-DELIVERED", "orderNumber"],
    "invoice.paid": ["/invoices", "E2E-FIX-INV-PAID", "invoiceNumber"],
    "invoice.shippedLine": ["/invoices", "E2E-FIX-INV-SHIPPED", "invoiceNumber"],
    "purchaseOrder.billed": ["/inventory/purchase-orders", "E2E-FIX-PO-BILLED", "poNumber"],
    "vendorBill.received": ["/vendor-bills", "E2E-FIX-BILL-001", "billNumber"],
  };
  for (const [key, [p, search, field]] of Object.entries(want)) {
    assert.deepEqual(
      { path: MAP[key].path, search: MAP[key].search, field: MAP[key].field },
      { path: p, search, field },
      key,
    );
    assert.ok(seedSrc.includes(`"${search}"`), `${search} is not seeded`);
    const ids = await resolveSeedIds(
      MAP,
      [key],
      cfg,
      fakeFetch({ [p]: [{ id: `id-${key}`, [field]: search }] }),
    );
    assert.equal(ids[key], `id-${key}`);
  }
  assert.equal(MAP["purchaseOrder.billed"].searchParam, false);
});

test("W-2413 overdue keys: each resolves by its fixed number and that number is seeded by e2e-seed.js", async () => {
  const seedSrc = readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "../../apps/api/scripts/e2e-seed.js"),
    "utf8",
  );
  const want = {
    "invoice.overdue": ["/invoices", "E2E-FIX-INV-OVERDUE", "invoiceNumber"],
    "invoice.orderOverdue": ["/invoices", "E2E-FIX-INV-ORD-OVERDUE", "invoiceNumber"],
    "order.overdue": ["/orders", "E2E-FIX-ORD-OVERDUE", "orderNumber"],
  };
  for (const [key, [p, search, field]] of Object.entries(want)) {
    assert.deepEqual(
      { path: MAP[key]?.path, search: MAP[key]?.search, field: MAP[key]?.field },
      { path: p, search, field },
      key,
    );
    assert.ok(seedSrc.includes(search), `${search} is not seeded`);
    const ids = await resolveSeedIds(
      MAP,
      [key],
      cfg,
      fakeFetch({ [p]: [{ id: `id-${key}`, [field]: search }] }),
    );
    assert.equal(ids[key], `id-${key}`);
  }
});

// W-2423: the four keys the carrier, used-credit, online-card and freight fixtures are reached by.
const W2423_KEYS = {
  "invoice.creditUsed": {
    path: "/invoices",
    search: "E2E-FIX-INV-CREDITUSED",
    field: "invoiceNumber",
  },
  "invoice.onlineCard": {
    path: "/invoices",
    search: "E2E-FIX-INV-ONLINECARD",
    field: "invoiceNumber",
  },
  "creditNote.used": {
    path: "/credit-notes",
    search: "E2E-FIX-CN-USED",
    field: "creditNoteNumber",
  },
  "product.freight": { path: "/products", search: "E2E-FIX-FREIGHT", field: "sku" },
};
test("W-2423: the four new keys are in the map, resolve through the API, and each value is in the seed", async () => {
  const seed = readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "../../apps/api/scripts/e2e-seed.js"),
    "utf8",
  );
  const rowsByPath = {};
  for (const [key, want] of Object.entries(W2423_KEYS)) {
    assert.deepEqual(MAP[key], want, key);
    assert.ok(seed.includes(want.search), `${want.search} is written by e2e-seed.js`);
    (rowsByPath[want.path] ??= []).push({ id: `id-${key}`, [want.field]: want.search });
  }
  const ids = await resolveSeedIds(MAP, Object.keys(W2423_KEYS), cfg, fakeFetch(rowsByPath));
  assert.deepEqual(ids, Object.fromEntries(Object.keys(W2423_KEYS).map((k) => [k, `id-${k}`])));
});
