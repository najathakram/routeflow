import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { run } from "./runner.mjs";

const USER = "uSeR-zq1";
const PASS = "pAsS-zq2";
// A login page that requires Workspace ID: without it the click never reaches /dashboard.
// When the sign-in fails the error echoes the typed values, as a real locator error can.
const fakeChromium = () => ({
  launch: async () => ({
    close: async () => {},
    newContext: async () => ({
      close: async () => {},
      newPage: async () => {
        const v = {};
        const loc = (k) => ({ fill: async (x) => (v[k] = x), click: async () => {} });
        return {
          on: () => {},
          goto: async () => {},
          screenshot: async () => {},
          getByLabel: (l) => loc(l),
          getByPlaceholder: (l) => loc(l),
          getByRole: () => loc("btn"),
          waitForURL: async () => {
            if (!v["Workspace ID"])
              throw new Error(
                `Workspace ID is required (typed ${v["Username or email"]}/${v["Enter your password"]})\nCall log: x`,
              );
          },
        };
      },
    }),
  }),
});
const go = async (env, tenant) => {
  const outDir = mkdtempSync(path.join(tmpdir(), "beta-run-"));
  if (tenant) process.env.BETA_LOGIN_TENANT = tenant;
  else delete process.env.BETA_LOGIN_TENANT;
  const spec = {
    rows: [{ name: "r", path: "/x", steps: [] }],
    outDir,
    baseUrl: "http://localhost:3001",
    slug: "e2e-routeflow",
    user: USER,
    pass: PASS,
  };
  const r = await run(spec, { chromium: fakeChromium() });
  const lines = readFileSync(path.join(outDir, "flow.log"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  return { r, lines, raw: readFileSync(path.join(outDir, "flow.log"), "utf8") };
};

test("the runner fills Workspace ID (default e2e-routeflow) and gets past login", async () => {
  const { r, lines } = await go();
  assert.equal(r.failed, 0);
  assert.equal(lines[0].step, "login");
});
test("a non-test BETA_LOGIN_TENANT is refused before any login", async () => {
  await assert.rejects(go({}, "acme-live"), /not an approved test tenant/);
});
test("a setup failure names the cause and never carries the user or pass", async () => {
  const outDir = mkdtempSync(path.join(tmpdir(), "beta-run-"));
  delete process.env.BETA_LOGIN_TENANT;
  const ch = fakeChromium();
  const l = await ch.launch();
  const bad = {
    launch: async () => ({
      ...l,
      newContext: async () => ({
        close: async () => {},
        newPage: async () => ({
          on: () => {},
          goto: async () => {
            throw new Error(`Workspace ID is required (${USER}/${PASS})\nCall log: x`);
          },
          screenshot: async () => {},
        }),
      }),
    }),
  };
  const spec = {
    rows: [{ name: "r", path: "/x", steps: [] }],
    outDir,
    baseUrl: "http://localhost:3001",
    slug: "e2e-routeflow",
    user: USER,
    pass: PASS,
  };
  const r = await run(spec, { chromium: bad });
  const raw = readFileSync(path.join(outDir, "flow.log"), "utf8");
  assert.ok(r.failed > 0);
  assert.match(raw, /"step":"setup","ok":false/);
  assert.match(raw, /Workspace ID is required/);
  assert.doesNotMatch(raw, new RegExp(USER));
  assert.doesNotMatch(raw, new RegExp(PASS));
  assert.doesNotMatch(raw, /Call log/);
});
