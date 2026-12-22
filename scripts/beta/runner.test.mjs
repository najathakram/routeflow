import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { run } from "./runner.mjs";
import { BETA_WIDTHS } from "./config.mjs";

// run() takes validated rows, which always carry widths
const allWidths = (rows) => rows.map((r) => ({ widths: BETA_WIDTHS, ...r }));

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
const spy = (c, f) => ({ launch: async () => (f(), c.launch()) });
const go = async (env, tenant, onLaunch = () => {}) => {
  const outDir = mkdtempSync(path.join(tmpdir(), "beta-run-"));
  if (tenant) process.env.BETA_LOGIN_TENANT = tenant;
  else delete process.env.BETA_LOGIN_TENANT;
  const spec = {
    rows: allWidths([{ name: "r", path: "/x", steps: [] }]),
    outDir,
    baseUrl: "http://localhost:3001",
    slug: "e2e-routeflow",
    user: USER,
    pass: PASS,
  };
  const r = await run(spec, { chromium: spy(fakeChromium(), onLaunch) });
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
  let launched = 0;
  await assert.rejects(
    go({}, "acme-live", () => launched++),
    /not an approved test tenant/,
  );
  assert.equal(launched, 0);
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
    rows: allWidths([{ name: "r", path: "/x", steps: [] }]),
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

const run1 = async (user, pass, msg) => {
  const outDir = mkdtempSync(path.join(tmpdir(), "beta-run-"));
  delete process.env.BETA_LOGIN_TENANT;
  const page = {
    on: () => {},
    goto: async () => {
      throw new Error(msg);
    },
    screenshot: async () => {},
  };
  const ch = {
    launch: async () => ({
      close: async () => {},
      newContext: async () => ({ close: async () => {}, newPage: async () => page }),
    }),
  };
  await run(
    {
      rows: allWidths([{ name: "r", path: "/x", steps: [] }]),
      outDir,
      baseUrl: "http://localhost:3001",
      slug: "e2e-routeflow",
      user,
      pass,
    },
    { chromium: ch },
  );
  return readFileSync(path.join(outDir, "flow.log"), "utf8");
};

test("secrets are masked longest-first (overlapping prefix) and URL-encoded", async () => {
  const a = await run1("ab", "ab99", "bad ab / ab99");
  assert.match(a, /bad \*\*\* \/ \*\*\*"/);
  assert.doesNotMatch(a, /99/);
});
test("an encoded password is masked in the setup note", async () => {
  const b = await run1("u1", "p@ss word", "GET /x?pw=p%40ss%20word failed");
  assert.doesNotMatch(b, /p%40ss/);
  assert.match(b, /pw=\*\*\* failed/);
});
test("the form-encoded copy (space as +) is masked too", async () => {
  const c = await run1("u1", "p@ss word", "POST body pw=p%40ss+word&u=u1 failed");
  assert.doesNotMatch(c, /p%40ss/);
  assert.match(c, /pw=\*\*\*&u=\*\*\* failed/);
});

// A page whose first text/role match is hidden and a later one is visible. Without a visible filter, .first() is the hidden one and waits out.
const waitPage = (calls) => {
  const els = [{ visible: false }, { visible: true }];
  const loc = (kind, arg, onlyVisible) => ({
    filter: (o) => loc(kind, arg, o?.visible === true),
    first: () => ({
      waitFor: async () => {
        calls.push({ kind, arg, onlyVisible });
        const el = onlyVisible ? els.find((e) => e.visible) : els[0];
        if (!el.visible) throw new Error("hidden: timeout");
      },
    }),
  });
  const base = (l) => ({ fill: async () => {}, click: async () => {}, ...l });
  return {
    on: () => {},
    goto: async () => {},
    screenshot: async () => {},
    getByLabel: () => base({}),
    getByPlaceholder: () => base({}),
    getByText: (t) => loc("text", t, false),
    getByRole: (r, o) => (o?.name === "Sign in" ? base({}) : loc("role", { r, o }, false)),
    waitForURL: async () => {},
    keyboard: { press: async () => {} },
  };
};
const waitRun = async (step) => {
  const calls = [];
  const outDir = mkdtempSync(path.join(tmpdir(), "beta-run-"));
  delete process.env.BETA_LOGIN_TENANT;
  const ch = {
    launch: async () => ({
      close: async () => {},
      newContext: async () => ({ close: async () => {}, newPage: async () => waitPage(calls) }),
    }),
  };
  const r = await run(
    {
      rows: allWidths([{ name: "r", path: "/x", steps: [step] }]),
      outDir,
      baseUrl: "http://localhost:3001",
      slug: "e2e-routeflow",
      user: USER,
      pass: PASS,
    },
    { chromium: ch },
  );
  return { r, calls };
};
test("waitFor {text} waits on the visible match, not a hidden first one", async () => {
  const { r, calls } = await waitRun({ waitFor: { text: "Saved" } });
  assert.equal(r.failed, 0);
  assert.equal(calls[0].kind, "text");
});
test("waitFor {role,name} uses getByRole and the visible match", async () => {
  const { r, calls } = await waitRun({ waitFor: { role: "dialog", name: "Edit" } });
  assert.equal(r.failed, 0);
  assert.deepEqual(calls[0].arg, { r: "dialog", o: { name: "Edit" } });
});

// W-1816: a row with "login": "pastdue" signs in to the e2e-pastdue workspace (field and x-tenant-slug header); others keep the default
const loginRun = async (rows) => {
  const outDir = mkdtempSync(path.join(tmpdir(), "beta-run-"));
  delete process.env.BETA_LOGIN_TENANT;
  const typed = [];
  const headers = [];
  const ch = {
    launch: async () => ({
      close: async () => {},
      newContext: async (o) => {
        headers.push(o.extraHTTPHeaders["x-tenant-slug"]);
        return {
          close: async () => {},
          newPage: async () => {
            const loc = (k) => ({
              fill: async (x) => k === "Workspace ID" && typed.push(x),
              click: async () => {},
            });
            return {
              on: () => {},
              goto: async () => {},
              screenshot: async () => {},
              getByLabel: loc,
              getByPlaceholder: loc,
              getByRole: loc,
              waitForURL: async () => {},
            };
          },
        };
      },
    }),
  };
  const spec = {
    rows: allWidths(rows),
    outDir,
    baseUrl: "http://localhost:3001",
    slug: "e2e-routeflow",
    user: USER,
    pass: PASS,
  };
  const r = await run(spec, { chromium: ch });
  return { r, typed, headers };
};
test("W-1816: login pastdue signs in to e2e-pastdue; a row without it stays on the default workspace", async () => {
  const { r, typed, headers } = await loginRun([
    { name: "pd", path: "/dashboard", steps: [], login: "pastdue" },
    { name: "plain", path: "/dashboard", steps: [] },
  ]);
  assert.equal(r.failed, 0);
  assert.deepEqual(typed.slice(0, 3), ["e2e-pastdue", "e2e-pastdue", "e2e-pastdue"]);
  assert.deepEqual(typed.slice(3), ["e2e-routeflow", "e2e-routeflow", "e2e-routeflow"]);
  assert.deepEqual(headers, typed);
});
test("W-2423: login carrierOnly signs in to e2e-carrier; a row without it stays on the default workspace", async () => {
  const { r, typed, headers } = await loginRun([
    { name: "co", path: "/orders/new", steps: [], login: "carrierOnly" },
    { name: "plain", path: "/dashboard", steps: [] },
  ]);
  assert.equal(r.failed, 0);
  assert.deepEqual(typed.slice(0, 3), ["e2e-carrier", "e2e-carrier", "e2e-carrier"]);
  assert.deepEqual(typed.slice(3), ["e2e-routeflow", "e2e-routeflow", "e2e-routeflow"]);
  assert.deepEqual(headers, typed);
});
test("W-1816: an unknown login is refused before the browser starts", async () => {
  await assert.rejects(
    loginRun([{ name: "x", path: "/x", steps: [], login: "acme-live" }]),
    /unknown login/,
  );
});

// W-2348: a persona row signs in as its own seeded user (password read from the seed by const name); other rows keep the admin
const personaRun = async (rows, deps = {}) => {
  const outDir = mkdtempSync(path.join(tmpdir(), "beta-run-"));
  delete process.env.BETA_LOGIN_TENANT;
  const logins = [];
  let contexts = 0;
  const ch = {
    launch: async () => ({
      close: async () => {},
      newContext: async () => {
        const id = ++contexts;
        return {
          close: async () => {},
          newPage: async () => {
            const v = {};
            const loc = (k) => ({
              fill: async (x) => (v[k] = x),
              click: async () => logins.push({ ctx: id, ...v }),
            });
            return {
              on: () => {},
              goto: async () => {},
              screenshot: async () => {},
              getByLabel: loc,
              getByPlaceholder: loc,
              getByRole: loc,
              waitForURL: async () => {},
            };
          },
        };
      },
    }),
  };
  const spec = {
    rows: allWidths(rows),
    outDir,
    baseUrl: "http://localhost:3001",
    slug: "e2e-routeflow",
    user: USER,
    pass: PASS,
  };
  const r = await run(spec, { chromium: ch, readSeedConst: (n) => `pw-of-${n}`, ...deps });
  return { r, logins };
};
test("W-2348: a persona row signs in as its own user and password; the admin session is never reused", async () => {
  const { r, logins } = await personaRun([
    { name: "po", path: "/x", steps: [], login: "pricingOff" },
    { name: "plain", path: "/x", steps: [] },
  ]);
  assert.equal(r.failed, 0);
  const u = (l) => [l["Workspace ID"], l["Username or email"], l["Enter your password"]];
  assert.equal(logins.length, 6);
  for (const l of logins.slice(0, 3))
    assert.deepEqual(u(l), ["e2e-routeflow", "e2e_pricing_off", "pw-of-PRICING_OFF_PASSWORD"]);
  for (const l of logins.slice(3)) assert.deepEqual(u(l), ["e2e-routeflow", USER, PASS]);
  assert.equal(new Set(logins.map((l) => l.ctx)).size, 6); // one fresh context per row and width
});
test("W-2348: the persona password is not read for rows that do not use it; a missing const refuses before the browser", async () => {
  let reads = 0;
  await personaRun([{ name: "pd", path: "/x", steps: [], login: "pastdue" }], {
    readSeedConst: () => reads++,
  });
  assert.equal(reads, 0);
  await assert.rejects(
    personaRun([{ name: "po", path: "/x", steps: [], login: "pricingOff" }], {
      readSeedConst: (n) => {
        throw new Error(`seed const ${n} missing`);
      },
    }),
    /PRICING_OFF_PASSWORD missing/,
  );
});

// A page that records its listeners; goto fires the scripted events, as the browser would.
const evPage = (events) => {
  const h = {};
  return {
    on: (n, f) => (h[n] = f),
    goto: async (u) => {
      if (u === "/x") for (const e of events) h[e.t]?.(e.ev);
    },
    screenshot: async () => {},
    getByLabel: () => ({ fill: async () => {} }),
    getByPlaceholder: () => ({ fill: async () => {} }),
    getByRole: () => ({ click: async () => {} }),
    waitForURL: async () => {},
  };
};
const resp = (method, status, p = "/api/v1/products/barcode/123") => ({
  t: "response",
  ev: {
    status: () => status,
    url: () => `http://localhost:3000${p}`,
    request: () => ({ method: () => method }),
  },
});
const cons = (p = "/api/v1/products/barcode/123") => ({
  t: "console",
  ev: {
    type: () => "error",
    text: () => "Failed to load resource: the server responded with a status of 404 (Not Found)",
    location: () => ({ url: `http://localhost:3000${p}` }),
  },
});
const expRun = async (
  events,
  expect = [{ method: "GET", path: "/api/v1/products/barcode/", status: 404 }],
) => {
  const outDir = mkdtempSync(path.join(tmpdir(), "beta-run-"));
  delete process.env.BETA_LOGIN_TENANT;
  const ch = {
    launch: async () => ({
      close: async () => {},
      newContext: async () => ({ close: async () => {}, newPage: async () => evPage(events) }),
    }),
  };
  const r = await run(
    {
      rows: allWidths([{ name: "r", path: "/x", steps: [], expect }]),
      outDir,
      baseUrl: "http://localhost:3001",
      slug: "e2e-routeflow",
      user: USER,
      pass: PASS,
    },
    { chromium: ch },
  );
  const lines = readFileSync(path.join(outDir, "flow.log"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  return { r, last: lines.at(-1), lines };
};
test("expect: the matching 404 and its console line are not recorded, in either event order", async () => {
  for (const evs of [
    [resp("GET", 404), cons()],
    [cons(), resp("GET", 404)],
  ]) {
    const { r, last } = await expRun(evs);
    assert.equal(r.failed, 0);
    assert.deepEqual(last.failedRequests, []);
    assert.deepEqual(last.consoleErrors, []);
  }
});
test("expect: the same path at 500, another path's 404 and another method are still recorded", async () => {
  for (const evs of [
    [resp("GET", 404), resp("GET", 500)],
    [resp("GET", 404), resp("GET", 404, "/api/v1/orders/9"), cons("/api/v1/orders/9")],
    [resp("GET", 404), resp("POST", 404)],
  ]) {
    const { last } = await expRun(evs);
    assert.equal(last.failedRequests.length, 1, JSON.stringify(last));
  }
  const { last } = await expRun([resp("GET", 404), cons(), cons("/api/v1/orders/9")]);
  assert.equal(last.consoleErrors.length, 1);
});
test("expect: a declared response that never arrives fails the row with a clear message", async () => {
  const { r, last } = await expRun([resp("GET", 200)]);
  assert.ok(r.failed > 0);
  assert.equal(last.ok, false);
  assert.match(last.error, /expected GET \/api\/v1\/products\/barcode\/ 404 never arrived/);
});

test("W-1907: every screenshot is taken with animations disabled", async () => {
  const shots = [];
  const base = fakeChromium();
  const chromium = {
    launch: async () => {
      const b = await base.launch();
      return {
        ...b,
        newContext: async () => {
          const c = await b.newContext();
          return {
            ...c,
            newPage: async () => ({
              ...(await c.newPage()),
              screenshot: async (o) => shots.push(o),
            }),
          };
        },
      };
    },
  };
  delete process.env.BETA_LOGIN_TENANT;
  const outDir = mkdtempSync(path.join(tmpdir(), "beta-run-"));
  await run(
    {
      rows: allWidths([{ name: "r", path: "/x", steps: [] }]),
      outDir,
      baseUrl: "http://localhost:3001",
      slug: "e2e-routeflow",
      user: USER,
      pass: PASS,
    },
    { chromium },
  );
  assert.ok(shots.length > 0, "the runner took no screenshot");
  for (const o of shots) {
    assert.equal(o.animations, "disabled");
    assert.equal(o.fullPage, true);
  }
});

test("W-2541: the runner opens a context and takes a picture only at a row's own widths", async () => {
  const opened = [];
  const shots = [];
  const base = fakeChromium();
  const chromium = {
    launch: async () => {
      const b = await base.launch();
      return {
        ...b,
        newContext: async (o) => {
          opened.push(o.viewport.width);
          const c = await b.newContext();
          return {
            ...c,
            newPage: async () => ({
              ...(await c.newPage()),
              screenshot: async (s) => shots.push(path.basename(s.path)),
            }),
          };
        },
      };
    },
  };
  delete process.env.BETA_LOGIN_TENANT;
  await run(
    {
      rows: [
        { name: "wide", path: "/x", steps: [], widths: [1440, 768] },
        { name: "phone", path: "/x", steps: [], widths: [390] },
      ],
      outDir: mkdtempSync(path.join(tmpdir(), "beta-run-")),
      baseUrl: "http://localhost:3001",
      slug: "e2e-routeflow",
      user: USER,
      pass: PASS,
    },
    { chromium },
  );
  assert.deepEqual(opened, [1440, 768, 390]);
  assert.deepEqual(shots, ["wide@1440.png", "wide@768.png", "phone@390.png"]);
});
