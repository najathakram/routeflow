import { spawnSync } from "node:child_process";
import path from "node:path";

// Tooling lesson (railway-run-target) — apps/api/scripts/e2e-seed.js contract.
//
// The script used to default DATABASE_URL to a hardcoded localhost URL, so a run under
// `railway run --service postgres` (which exposes only POSTGRES_USER/POSTGRES_PASSWORD/
// POSTGRES_DB/RAILWAY_TCP_PROXY_DOMAIN/RAILWAY_TCP_PROXY_PORT — never DATABASE_URL) silently
// seeded the LOCAL dev database instead of the intended target. It now resolves its target
// through the shared apps/api/scripts/lib/railway-db-url.mjs helper (same one prod-migrate.mjs
// and schema-drift.mjs use) and always logs the resolved host — never the password — before
// connecting. These cases drive the real script via spawnSync with `--print-target` and
// assert what it prints, which is deterministic and never touches a database.
//
// `--print-target` makes the script exit 0 right after logging its resolved target, before
// opening any Pool/PrismaClient connection — so this spec never needs a reachable (or
// deliberately unreachable) Postgres behind the resolved address. That matters most for case
// (c): without the flag it would run the real script against its hardcoded local-dev default
// (localhost:5432/routeflow_dev), which a developer's machine may legitimately have live via
// `npm run db:up` — a Jest spec must never touch a database, seeded or otherwise.

const SCRIPT = path.resolve(__dirname, "../../scripts/e2e-seed.js");

function scrubbedEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.DATABASE_URL;
  for (const key of Object.keys(env)) {
    if (key.startsWith("RAILWAY_") || key.startsWith("POSTGRES_")) {
      delete env[key];
    }
  }
  return { ...env, ...extra };
}

function run(env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [SCRIPT, "--print-target"], {
    encoding: "utf8",
    env,
    timeout: 20_000,
  });
}

describe("e2e-seed.js DATABASE_URL resolution (tooling lesson: railway-run-target)", () => {
  it("DATABASE_URL wins when the Railway proxy vars are absent", () => {
    const res = run(scrubbedEnv({ DATABASE_URL: "postgresql://u:p@127.0.0.1:65533/testdb" }));
    const combined = res.stdout + res.stderr;

    expect(combined).not.toContain("Cannot find module");
    expect(res.stdout).toContain("e2e-seed: target host = 127.0.0.1:65533/testdb");
    expect(res.stdout).not.toContain("using the local default");
    // --print-target exits 0 right after printing — no connection is ever attempted.
    expect(res.status).toBe(0);
  });

  it("POSTGRES_* builds the resolved URL (encoded password, wins over an incomplete/other DATABASE_URL)", () => {
    const res = run(
      scrubbedEnv({
        // Present but must be IGNORED: proxy vars win over DATABASE_URL (the same priority
        // prod-migrate.mjs/schema-drift.mjs use, documented in railway-db-url.mjs — under
        // `railway run` DATABASE_URL is the unreachable *.railway.internal host).
        DATABASE_URL: "postgresql://ignored:ignored@example.invalid:1/ignored",
        POSTGRES_USER: "u",
        POSTGRES_PASSWORD: "p@ss:word",
        POSTGRES_DB: "testdb",
        RAILWAY_TCP_PROXY_DOMAIN: "127.0.0.1",
        RAILWAY_TCP_PROXY_PORT: "65533",
      }),
    );
    const combined = res.stdout + res.stderr;

    // A correctly encoded password is a precondition for `new URL()` (used to derive the
    // logged host) parsing the authority section right at all — an unencoded "@" or ":"
    // in the password would corrupt host/port parsing and this line would show something
    // other than the real target.
    expect(res.stdout).toContain("e2e-seed: target host = 127.0.0.1:65533/testdb");
    expect(combined).not.toContain("example.invalid");
    expect(combined).not.toContain("p@ss:word");
    expect(combined).not.toContain(encodeURIComponent("p@ss:word"));
    // --print-target exits 0 right after printing — no connection is ever attempted.
    expect(res.status).toBe(0);
  });

  it("falls back to the local default — loudly — when neither DATABASE_URL nor POSTGRES_* are set", () => {
    const res = run(scrubbedEnv());

    expect(res.stdout).toContain(
      "e2e-seed: DATABASE_URL not set and no POSTGRES_* vars — using the local default",
    );
    expect(res.stdout).toContain("e2e-seed: target host = localhost:5432/routeflow_dev");
    // --print-target exits before the script would otherwise connect to that local
    // default — deterministic regardless of whether this box has `npm run db:up` live.
    expect(res.status).toBe(0);
  });

  // #2146: --print-target never opens a connection or hashes a password, so it must not pay
  // ~2.3s per child loading @prisma/client, the pg adapter, pg and bcrypt (the spec spawns it 3x
  // and timed out under load). A preload records every module the script requires before its own
  // process.exit(0), and the pin fails if any of the four heavy ones was loaded.
  it("--print-target does not load @prisma/client, @prisma/adapter-pg, pg or bcrypt", () => {
    const recorder = `
      const Module = require("module");
      const seen = [];
      const orig = Module.prototype.require;
      Module.prototype.require = function (id) { seen.push(String(id)); return orig.apply(this, arguments); };
      process.on("exit", () => process.stderr.write("REQUIRED:" + JSON.stringify(seen) + "\\n"));
      require(${JSON.stringify(SCRIPT)});
    `;
    const res = spawnSync(process.execPath, ["-e", recorder, "--", "--print-target"], {
      encoding: "utf8",
      env: scrubbedEnv({ DATABASE_URL: "postgresql://u:p@127.0.0.1:65533/testdb" }),
      timeout: 60_000,
    });
    const line = res.stderr.split("\n").find((l) => l.startsWith("REQUIRED:"));

    expect(res.status).toBe(0);
    expect(line).toBeDefined();
    const required: string[] = JSON.parse(line!.slice("REQUIRED:".length));
    const heavy = required.filter((id) =>
      /@prisma\/client|@prisma\/adapter-pg|\/pg$|bcrypt/.test(id),
    );
    expect(heavy).toEqual([]);
  });
});

// #2295 review: the units_v1 grant + Case fixture (#2195) must never run against a non-local
// target — agents never flip a production flag (the owner grants units_v1). `--print-target`
// prints the plan from the SAME `isLocalDbTarget` predicate the gate uses, and never connects.
describe("e2e-seed.js units_v1 fixture runs only against a local DB (#2195 / #2295)", () => {
  it.each([
    ["a Railway proxy host", "postgresql://u:p@monorail.proxy.rlwy.net:5432/railway"],
    ["an internal Railway host", "postgresql://u:p@postgres.railway.internal:5432/railway"],
    ["any remote host", "postgresql://u:p@db.example.com:5432/x"],
  ])("SKIPS the grant and fixture for %s", (_label, url) => {
    const res = run(scrubbedEnv({ DATABASE_URL: url }));
    expect(res.stdout).toContain("e2e-seed: units_v1 fixture = skipped (non-local target)");
    expect(res.stdout).not.toContain("units_v1 fixture = run");
    expect(res.status).toBe(0);
  });

  it("runs it for the local compose target", () => {
    const res = run(scrubbedEnv({ DATABASE_URL: "postgresql://u:p@localhost:5432/routeflow_dev" }));
    expect(res.stdout).toContain("e2e-seed: units_v1 fixture = run (local target)");
    expect(res.status).toBe(0);
  });

  it("the ungated writer is reachable only through the local-target gate", () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const src: string = require("node:fs").readFileSync(SCRIPT, "utf8");
    // Exactly one call of the ungated writer, and it sits inside ensureUnitsFixtureIfLocal AFTER
    // its isLocalDbTarget early return.
    expect(src.match(/await ensureUnitsFixture\(/g)).toHaveLength(1);
    const gate = src.slice(
      src.indexOf("async function ensureUnitsFixtureIfLocal("),
      src.indexOf("async function ensureUnitsFixture(tenantId)"),
    );
    expect(gate).toMatch(
      /if \(!isLocalDbTarget\(dbUrl\)\) \{[\s\S]*?return;[\s\S]*?await ensureUnitsFixture\(/,
    );
    // Both main() branches (existing tenant, fresh tenant) go through the gate.
    expect(src.match(/await ensureUnitsFixtureIfLocal\(/g)).toHaveLength(2);
  });

  it("row 601: a reseed puts the units fixtures' prices back (upsert update resets price and tiers)", () => {
    const src: string = require("node:fs").readFileSync(SCRIPT, "utf8");
    const fixture = src.slice(
      src.indexOf("async function ensureUnitsFixture(tenantId)"),
      src.indexOf("async function ensureBuyerFixtureIfLocal("),
    );
    expect(fixture).toMatch(
      /update: \{ isActive: true, pricePerUnit: UNITS_PRODUCT\.pricePerUnit, \.\.\.ZERO_TIERS \}/,
    );
    expect(fixture).toMatch(/update: \{ price: UNITS_CASE\.price, \.\.\.NULL_UNIT_TIERS \}/);
    expect(fixture).toMatch(/pricePerUnit: CASE_DEFAULT_PRODUCT\.pricePerUnit, \.\.\.ZERO_TIERS/);
    expect(fixture).toMatch(
      /price: CASE_DEFAULT_LEVEL\.price, \.\.\.NULL_UNIT_TIERS, isDefaultSelling: true/,
    );
  });
});

// W-2413: the landed_cost add-on on e2e-routeflow is granted only against a provably-local DB. The seed also runs against
// production, and an agent never grants an add-on there (same gate and same proof as the units_v1 fixture above).
describe("e2e-seed.js landed_cost add-on runs only against a local DB (W-2413)", () => {
  it.each([
    ["a Railway proxy host", "postgresql://u:p@monorail.proxy.rlwy.net:5432/railway"],
    ["an internal Railway host", "postgresql://u:p@postgres.railway.internal:5432/railway"],
    ["any remote host", "postgresql://u:p@db.example.com:5432/x"],
  ])("SKIPS the add-on for %s", (_label, url) => {
    const res = run(scrubbedEnv({ DATABASE_URL: url }));
    expect(res.stdout).toContain("e2e-seed: landed_cost add-on = skipped (non-local target)");
    expect(res.stdout).not.toContain("landed_cost add-on = run");
    expect(res.status).toBe(0);
  });

  it("runs it for the local compose target", () => {
    const res = run(scrubbedEnv({ DATABASE_URL: "postgresql://u:p@localhost:5432/routeflow_dev" }));
    expect(res.stdout).toContain("e2e-seed: landed_cost add-on = run (local target)");
    expect(res.status).toBe(0);
  });

  it("the only landed_cost grant sits inside the local-target gate, after its early return, called from both branches", () => {
    const src: string = require("node:fs").readFileSync(SCRIPT, "utf8");
    expect(src.match(/ensureAddon\([^)]*LANDED_COST_ADDON\)/g)).toHaveLength(1);
    const start = src.indexOf("async function ensureLandedCostAddonIfLocal(");
    expect(start).toBeGreaterThan(-1);
    const gate = src.slice(start, src.indexOf("\n}\n", start));
    expect(gate).toMatch(
      /if \(!isLocalDbTarget\(dbUrl\)\) \{[\s\S]*?return;[\s\S]*?await ensureAddon\([^)]*LANDED_COST_ADDON\)/,
    );
    // Both main() branches (existing tenant, fresh tenant) go through the gate.
    expect(src.match(/await ensureLandedCostAddonIfLocal\(/g)).toHaveLength(2);
  });
});

// W-2423: the carrier-only business, the used credit, the online card payment and the posted freight exist only on a
// provably-local DB. The seed also runs against production, and these money and stock rows are needed only by betas.
describe("e2e-seed.js W-2423 beta fixtures run only against a local DB", () => {
  it.each([
    ["a Railway proxy host", "postgresql://u:p@monorail.proxy.rlwy.net:5432/railway"],
    ["an internal Railway host", "postgresql://u:p@postgres.railway.internal:5432/railway"],
    ["any remote host", "postgresql://u:p@db.example.com:5432/x"],
  ])("SKIPS the fixtures for %s", (_label, url) => {
    const res = run(scrubbedEnv({ DATABASE_URL: url }));
    expect(res.stdout).toContain("e2e-seed: W-2423 beta fixtures = skipped (non-local target)");
    expect(res.stdout).not.toContain("W-2423 beta fixtures = run");
    expect(res.status).toBe(0);
  });

  it("runs them for the local compose target", () => {
    const res = run(scrubbedEnv({ DATABASE_URL: "postgresql://u:p@localhost:5432/routeflow_dev" }));
    expect(res.stdout).toContain("e2e-seed: W-2423 beta fixtures = run (local target)");
    expect(res.status).toBe(0);
  });

  it.each([
    ["ensureBetaStateFixtures2IfLocal", "ensureBetaStateFixtures2"],
    ["ensureCarrierTenantIfLocal", "ensureCarrierTenant"],
    ["ensureInvoiceLedTenantIfLocal", "ensureInvoiceLedTenant"],
  ])(
    "%s holds the local check before its first write, calls the writer once, and both main() branches reach it",
    (gateName, writerName) => {
      const src: string = require("node:fs").readFileSync(SCRIPT, "utf8");
      // Exactly one call of the ungated writer, and it sits inside the gate AFTER its isLocalDbTarget early return.
      expect(src.match(new RegExp(`await ${writerName}\\(`, "g"))).toHaveLength(1);
      const start = src.indexOf(`async function ${gateName}(`);
      expect(start).toBeGreaterThan(-1);
      const gate = src.slice(start, src.indexOf("\n}\n", start));
      expect(gate).toMatch(
        new RegExp(
          `if \\(!isLocalDbTarget\\(dbUrl\\)\\) \\{[\\s\\S]*?return;[\\s\\S]*?await ${writerName}\\(`,
        ),
      );
      // Both main() branches (existing tenant, fresh tenant) go through the gate.
      expect(src.match(new RegExp(`await ${gateName}\\(`, "g"))).toHaveLength(2);
    },
  );
});

// W-2423: the discounted sale is a price-level line (SPECIAL, list kept as the original price) whose subtotal comes from the
// pricing package, and it is written inside the local-only gate through the one delivered-order writer.
describe("e2e-seed.js W-2423 discounted sale", () => {
  const src: string = require("node:fs").readFileSync(SCRIPT, "utf8");

  it("prices the line with computeLineSubtotal and roundMoney, never qty * price", () => {
    expect(src).toMatch(
      /const \{ computeLineSubtotal, roundMoney \} = require\("@routeflow\/pricing"\)/,
    );
    const start = src.indexOf("async function ensureDeliveredOrder(");
    const writer = src.slice(start, src.indexOf("\n}\n", start));
    expect(writer).toMatch(/roundMoney\(\s*computeLineSubtotal\(/);
    expect(writer).toMatch(
      /priceType: spec\.priceType, originalPrice: cents\(spec\.originalCents\)/,
    );
  });

  it("declares a SPECIAL line below list on its own product, and reuses ensureDeliveredOrder", () => {
    const spec = src.slice(
      src.indexOf("const DISCOUNT_ORDER = {"),
      src.indexOf("const DISCOUNT_INVOICE_NUMBER"),
    );
    expect(spec).toMatch(/priceType: "SPECIAL"/);
    expect(spec).toMatch(/qty: 2/);
    const unit = Number(/unitCents: (\d+)/.exec(spec)?.[1]);
    const list = Number(/originalCents: (\d+)/.exec(spec)?.[1]);
    expect(unit).toBeGreaterThan(0);
    expect(unit).toBeLessThan(list);
    expect(src).toMatch(/sku: "E2E-FIX-DISCOUNT"/);
    // Written inside ensureBetaStateFixtures2 (the local-only gate), through the one delivered-order writer.
    const gated = src.slice(
      src.indexOf("async function ensureBetaStateFixtures2("),
      src.indexOf("async function ensureUnitsFixture("),
    );
    expect(gated).toMatch(
      /ensureDeliveredOrder\(\s*tenantId,\s*saleCustomer\.id,\s*discounted,\s*DISCOUNT_ORDER/,
    );
  });
});
