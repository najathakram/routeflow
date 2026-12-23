import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveSeedIds, neededKeys, resolveRows } from "./seed-resolve.mjs";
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

test("W-2249 routeRun.dispatch resolves the fixture run by its notes marker from the run list, and e2e-seed.js seeds that marker", async () => {
  const seedSrc = readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "../../apps/api/scripts/e2e-seed.js"),
    "utf8",
  );
  assert.deepEqual(
    {
      path: MAP["routeRun.dispatch"]?.path,
      search: MAP["routeRun.dispatch"]?.search,
      field: MAP["routeRun.dispatch"]?.field,
      searchParam: MAP["routeRun.dispatch"]?.searchParam,
    },
    { path: "/route-runs", search: "E2E-FIX-RUN-DISPATCH", field: "notes", searchParam: false },
  );
  assert.ok(seedSrc.includes(`"E2E-FIX-RUN-DISPATCH"`), "E2E-FIX-RUN-DISPATCH is not seeded");
  const calls = [];
  const ids = await resolveSeedIds(
    MAP,
    ["routeRun.dispatch"],
    cfg,
    fakeFetch(
      {
        "/route-runs": [
          { id: "run-x", notes: "other" },
          { id: "run-5", notes: "E2E-FIX-RUN-DISPATCH" },
        ],
      },
      calls,
    ),
  );
  assert.deepEqual(ids, { "routeRun.dispatch": "run-5" });
  assert.doesNotMatch(calls[1].url, /search=/);
  assert.equal(
    substitutePath("/routes/{seed.routeRun.dispatch}/dispatch", ids),
    "/routes/run-5/dispatch",
  );
  await assert.rejects(
    resolveSeedIds(MAP, ["routeRun.dispatch"], cfg, fakeFetch({ "/route-runs": [] })),
    /routeRun\.dispatch/,
  );
});

test("W-2374 the dispatch run seeds its own CONFIRMED orders, never links the DELIVERED/SHIPPED beta orders, and guards its many-write", () => {
  const seedSrc = readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "../../apps/api/scripts/e2e-seed.js"),
    "utf8",
  );
  const start = seedSrc.indexOf("async function ensureDispatchRunFixture");
  const end = seedSrc.indexOf("// W-1816: fixtures in the states");
  assert.ok(start > 0 && end > start, "ensureDispatchRunFixture not found");
  const body = seedSrc.slice(start, end);
  assert.doesNotMatch(body, /BETA_DELIVERED_ORDER|BETA_SHIPPED_ORDER/);
  assert.match(body, /DISPATCH_ORDER_NUMBERS/);
  assert.match(body, /status: "CONFIRMED"/);
  assert.doesNotMatch(body, /status: "DELIVERED"/);
  // unlink of any other order on this run, behind the id guard (Prisma drops undefined where keys)
  assert.match(body, /orderNumber: \{ notIn: DISPATCH_ORDER_NUMBERS \}/);
  assert.match(body, /routeRunId: null, routeRunStopId: null/);
  const guard = body.indexOf("if (!tenantId");
  const manyWrite = body.indexOf("prisma.order.updateMany");
  assert.ok(guard > 0 && guard < manyWrite, "order.updateMany has no tenantId guard before it");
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
    "order.short": ["/orders", "E2E-FIX-ORD-SHORT", "orderNumber"],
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

// W-2423: the keys the used-credit, online-card, freight and discounted-sale fixtures are reached by.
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
  // W-2591: a $0.00 payment row beside the payment that still pays the invoice
  "invoice.movedToCredit": {
    path: "/invoices",
    search: "E2E-FIX-INV-MOVED",
    field: "invoiceNumber",
  },
  "creditNote.used": {
    path: "/credit-notes",
    search: "E2E-FIX-CN-USED",
    field: "creditNoteNumber",
  },
  "product.freight": { path: "/products", search: "E2E-FIX-FREIGHT", field: "sku" },
  "product.discounted": { path: "/products", search: "E2E-FIX-DISCOUNT", field: "sku" },
};
test("W-2423: the new keys are in the map, resolve through the API, and each value is in the seed", async () => {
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
test("a key that names its own workspace signs in there", async () => {
  const calls = [];
  const f = fakeFetch({ "/invoices": [{ id: "led-1", invoiceNumber: "E2E-FIX-INV-LED" }] }, calls);
  const ids = await resolveSeedIds(MAP, ["invoice.led"], cfg, f);
  assert.deepEqual(ids, { "invoice.led": "led-1" });
  assert.deepEqual(
    calls.map((c) => c.init.headers["x-tenant-slug"]),
    ["e2e-invoiceled", "e2e-invoiceled"],
  );
});
test("a seed token in a goto step is looked up and filled like one in the path", async () => {
  const rows = [
    {
      name: "a",
      path: "/invoices",
      steps: [{ goto: "/invoices/{seed.invoice.led}/edit" }, { click: "Save changes" }],
    },
  ];
  assert.deepEqual(neededKeys(rows), ["invoice.led"]);
  const f = fakeFetch({ "/invoices": [{ id: "led-1", invoiceNumber: "E2E-FIX-INV-LED" }] }, []);
  const [row] = await resolveRows(rows, MAP, cfg, f);
  assert.deepEqual(row.steps, [{ goto: "/invoices/led-1/edit" }, { click: "Save changes" }]);
});
