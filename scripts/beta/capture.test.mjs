import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  capture,
  assertLocalBase,
  assertTenant,
  loginTenant,
  setupError,
  readSeedConst,
} from "./capture.mjs";

const HEAD = "c".repeat(40);
const mk = (over = {}) => {
  const calls = { runner: 0 };
  const deps = {
    install: () => {},
    up: () => {},
    proofStack: () => ({
      status: 0,
      stdout: `proof-stack: api ${HEAD.slice(0, 12)} · required ${HEAD.slice(0, 12)} (x) · OK`,
    }),
    seed: () => {},
    runner: () => {
      calls.runner++;
      return { failed: 0 };
    },
    ...over,
  };
  return { deps, calls };
};
const args = {
  pr: 1,
  head: HEAD,
  slug: "e2e-routeflow",
  baseUrl: "http://localhost:3001",
  rows: [{ name: "r" }],
  outDir: "x",
};

test("9 stale image: exit 3, runner never called", () => {
  const { deps, calls } = mk({
    proofStack: () => ({ status: 1, stdout: "proof-stack: api old · STALE" }),
  });
  assert.equal(capture(args, deps), 3);
  assert.equal(calls.runner, 0);
});
test("10 tenant and URL guards throw before the browser", () => {
  const { deps, calls } = mk();
  assert.throws(() => capture({ ...args, slug: "acme-live" }, deps), /acme-live/);
  assert.throws(() => capture({ ...args, baseUrl: "https://app.example.com" }, deps), /localhost/);
  assert.throws(() => capture({ ...args, baseUrl: undefined }, deps), /localhost/);
  assert.equal(calls.runner, 0);
  assert.doesNotThrow(() => assertLocalBase("http://localhost:3001"));
  assert.doesNotThrow(() => assertTenant("e2e-routeflow"));
});
test("a clean run returns 0, a failed row returns 4, too many rows is refused", () => {
  assert.equal(capture(args, mk().deps), 0);
  assert.equal(capture(args, mk({ runner: () => ({ failed: 1 }) }).deps), 4);
  assert.throws(() => capture({ ...args, rows: Array(16).fill({ name: "r" }) }, mk().deps), /15/);
});

test("ids are resolved after the seed and the runner gets the resolved rows", () => {
  const order = [];
  let seen;
  const { deps } = mk({
    seed: () => order.push("seed"),
    resolveRows: (rows) => {
      order.push("resolve");
      return rows.map((r) => ({ ...r, path: "/resolved" }));
    },
    runner: ({ rows }) => {
      order.push("run");
      seen = rows;
      return { failed: 0 };
    },
  });
  assert.equal(capture(args, deps), 0);
  assert.deepEqual(order, ["seed", "resolve", "run"]);
  assert.equal(seen[0].path, "/resolved");
});

test("login tenant: BETA_LOGIN_TENANT defaults to the e2e seed tenant; a non-test slug is refused", () => {
  assert.equal(loginTenant({}), "e2e-routeflow");
  assert.equal(loginTenant({ BETA_LOGIN_TENANT: "qa-lite" }), "qa-lite");
  assert.throws(
    () => loginTenant({ BETA_LOGIN_TENANT: "acme-live" }),
    /not an approved test tenant/,
  );
});
test("setup error note: first line only, credential values masked", () => {
  const e = new Error("locator.fill: bad uSeR1 / pAss9\nCall log:\n  more");
  const m = setupError(e, ["uSeR1", "pAss9", undefined]);
  assert.equal(m, "locator.fill: bad *** / ***");
  assert.equal(setupError("plain"), "plain");
});

test("W-2348: readSeedConst reads a string const by name from the seed file and fails closed", () => {
  const f = path.join(mkdtempSync(path.join(tmpdir(), "seed-")), "seed.js");
  writeFileSync(f, 'const A_PASSWORD = "Zz9!x";\nconst EMPTY = "";\nconst N = process.env.X;\n');
  assert.equal(readSeedConst("A_PASSWORD", f), "Zz9!x");
  assert.throws(() => readSeedConst("MISSING", f), /MISSING/);
  assert.throws(() => readSeedConst("EMPTY", f), /EMPTY/);
  assert.throws(() => readSeedConst("N", f), /N/);
});
test("W-2348: the real seed carries the pricing-off persona password the persona map names", async () => {
  const { BETA_LOGINS } = await import("./config.mjs");
  const p = BETA_LOGINS.pricingOff;
  assert.equal(p.user, "e2e_pricing_off");
  assert.match(readSeedConst(p.passConst), /\S/);
});
test("W-2353: the real seed carries the finance-off persona password the persona map names", async () => {
  const { BETA_LOGINS } = await import("./config.mjs");
  const p = BETA_LOGINS.financeOff;
  assert.equal(p.tenant, "e2e-routeflow");
  assert.equal(p.user, "e2e_finance_off");
  assert.match(readSeedConst(p.passConst), /\S/);
});
