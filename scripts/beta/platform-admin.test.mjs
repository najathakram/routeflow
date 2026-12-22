// W-2570: the platformAdmin persona signs in on /admin-login as the local-only super-admin, and only it may open /admin.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { run } from "./runner.mjs";
import { validateRows } from "./rows.mjs";
import { validateBody } from "./validate-body.mjs";
import * as steps from "./run-next-steps.mjs";

const SA_USER = "sA-uSeR-zq3";
const SA_PASS = "sA-pAsS-zq4";
const ENV = { PLAYWRIGHT_SA_USERNAME: SA_USER, PLAYWRIGHT_SA_PASSWORD: SA_PASS };
const ROW = { name: "bo", path: "/admin/tenants", steps: [], login: "platformAdmin" };
const PLAIN = { name: "plain", path: "/dashboard", steps: [] };

const go = async (rows, { env = ENV, baseUrl = "http://localhost:3001", fail } = {}) => {
  const outDir = mkdtempSync(path.join(tmpdir(), "beta-sa-"));
  delete process.env.BETA_LOGIN_TENANT;
  const contexts = [];
  let launched = 0;
  const chromium = {
    launch: async () => {
      launched++;
      return {
        close: async () => {},
        newContext: async (o) => {
          const c = { headers: o.extraHTTPHeaders ?? {}, gotos: [], typed: {}, waits: [] };
          contexts.push(c);
          const loc = (k) => ({ fill: async (x) => (c.typed[k] = x), click: async () => {} });
          return {
            close: async () => {},
            newPage: async () => ({
              on: () => {},
              goto: async (u) => c.gotos.push(u),
              screenshot: async () => {},
              getByLabel: loc,
              getByPlaceholder: loc,
              getByRole: () => loc("button"),
              waitForURL: async (u) => {
                c.waits.push(u);
                if (fail) throw new Error(`no dashboard (${SA_USER}/${SA_PASS})`);
              },
            }),
          };
        },
      };
    },
  };
  const spec = { rows, outDir, baseUrl, slug: "e2e-routeflow", user: "admin-u", pass: "admin-p" };
  let r;
  let error;
  try {
    r = await run(spec, { chromium, env });
  } catch (e) {
    error = e;
  }
  const log = () => readFileSync(path.join(outDir, "flow.log"), "utf8");
  return { r, error, contexts, launched, log };
};

test("the persona signs in on /admin-login with the env account and no tenant header", async () => {
  const { r, error, contexts } = await go([ROW, PLAIN]);
  assert.equal(error, undefined);
  assert.equal(r.failed, 0);
  const [sa] = contexts;
  assert.deepEqual(sa.gotos, ["/admin-login", "/admin/tenants"]);
  assert.deepEqual(sa.typed, { "Platform admin username": SA_USER, Password: SA_PASS });
  assert.deepEqual(sa.headers, {});
  assert.deepEqual(sa.waits, ["**/admin/dashboard"]);
  // the row after it is the ordinary operator login, untouched
  assert.equal(contexts[3].gotos[0], "/login");
  assert.equal(contexts[3].typed["Username or email"], "admin-u");
});

for (const env of [{}, { PLAYWRIGHT_SA_USERNAME: SA_USER }, { PLAYWRIGHT_SA_PASSWORD: SA_PASS }])
  test(`missing env (${Object.keys(env).join() || "both"}) refuses before the browser`, async () => {
    const { error, launched } = await go([ROW], { env });
    assert.match(error.message, /row bo: login platformAdmin needs PLAYWRIGHT_SA_USERNAME/);
    assert.ok(!error.message.includes(SA_PASS));
    assert.equal(launched, 0);
  });

for (const baseUrl of [
  "https://example.com",
  "http://10.0.0.5:3001",
  "http://localhost.evil.test",
  "http://localhost:3001@evil.test",
  "http://localhost:9999",
  "not a url",
])
  test(`base URL ${baseUrl} is refused, naming the row and no secret`, async () => {
    const { error, launched } = await go([ROW], { baseUrl });
    assert.match(error.message, /row bo: login platformAdmin is local only/);
    assert.ok(!error.message.includes(SA_PASS) && !error.message.includes(SA_USER));
    assert.equal(launched, 0);
  });

test("a failed sign-in never writes the account to flow.log", async () => {
  const { r, log } = await go([ROW], { fail: true });
  assert.ok(r.failed > 0);
  assert.match(log(), /no dashboard/);
  assert.ok(!log().includes(SA_PASS) && !log().includes(SA_USER));
});

const body = (rows) => `\`\`\`beta-captures\n${JSON.stringify(rows)}\n\`\`\`\n`;

test("an /admin row with the persona passes the row and body checks", () => {
  assert.equal(validateRows([ROW], {}).length, 1);
  assert.deepEqual(validateBody(body([ROW]), {}), { ok: true, rows: 1 });
});

test("an /admin target without the persona is refused, naming the row", () => {
  for (const extra of [
    { path: "/admin/tenants" },
    { path: "/admin" },
    { path: "/admin?tab=1" },
    { path: "/x/../admin/tenants" },
    { path: "/admin/tenants", login: "pricingOff" },
    { path: "/dashboard", steps: [{ goto: "/admin/plans" }] },
  ]) {
    const rows = [{ name: "bo", ...extra }];
    assert.throws(
      () => validateRows(rows, {}),
      /row bo: \S*\/admin\S* needs "login": "platformAdmin"/,
    );
    assert.equal(validateBody(body(rows), {}).ok, false);
  }
});

test("paths that only start with the letters admin are not the back office", () => {
  assert.equal(validateRows([{ name: "a", path: "/admin-login" }], {}).length, 1);
});

test("the tick mints the local super-admin only when a row asks for it", () => {
  assert.deepEqual(steps.platformAdminSeed([ROW, PLAIN]), [["npm", ["run", "local:sa"]]]);
  assert.deepEqual(steps.platformAdminSeed([PLAIN]), []);
});
