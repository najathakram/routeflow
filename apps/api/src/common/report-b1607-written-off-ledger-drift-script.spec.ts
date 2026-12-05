import { spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { pathToFileURL } from "url";

/**
 * B1607: the owner-run, READ-ONLY count of WRITTEN_OFF invoices whose write-off ledger (Σ event amounts) no longer equals
 * confirmedBalance. Pinned by its --self-test (exact counts per bucket), by the no-DB exit code, and by source: read-only
 * first, no write statement, and nothing printed but counts and tenant ids.
 */
const API_DIR = path.resolve(__dirname, "../..");
const REPORT = path.resolve(API_DIR, "scripts/report-b1607-written-off-ledger-drift.mjs");
const code = fs.readFileSync(REPORT, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
const run = (args: string[]) =>
  spawnSync(process.execPath, [REPORT, ...args], {
    encoding: "utf8",
    cwd: API_DIR,
    env: { ...process.env, DATABASE_URL: "", PGHOST: "", RAILWAY_TCP_PROXY_DOMAIN: "" },
  });

describe("report-b1607-written-off-ledger-drift", () => {
  it("--self-test passes with no database", () => {
    const res = run(["--self-test"]);
    expect([res.status, res.stdout.trim(), res.stderr]).toEqual([0, "self-test ok", ""]);
  });

  it("exits 2 without connecting when no database is configured", () => {
    expect(run([]).status).toBe(2);
  });

  it("turns the session read-only before its first read, and has no write statement", () => {
    const readOnly = code.indexOf("SET default_transaction_read_only = on");
    expect(readOnly).toBeGreaterThan(-1);
    expect(readOnly).toBeLessThan(code.indexOf("PAGE_SQL, ["));
    expect(code).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP|CREATE)\b/);
  });

  it("reports counts and tenant ids only: no slug, invoice id or money figure reaches the output", () => {
    const prog =
      `import * as m from ${JSON.stringify(pathToFileURL(REPORT).href)};
` +
      `const rows = [{ id: "inv-1", tenantId: "t-1", slug: "acme", total: "130.00", paid: "0", ledger: "150.00", events: 1 },` +
      ` { id: "inv-2", tenantId: "t-2", slug: "qa-x", total: "9.99", paid: "0", ledger: "1.00", events: 1 }];
` +
      `console.log(JSON.stringify(m.summarize(m.foldPage(m.newAccumulator(), rows))));`;
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", prog], {
      encoding: "utf8",
      cwd: API_DIR,
    });
    expect(res.status).toBe(0);
    expect(res.stdout).not.toMatch(/acme|qa-x|inv-|130|150|9\.99/);
    expect(JSON.parse(res.stdout).live.tenants).toEqual([
      {
        tenantId: "t-1",
        writtenOff: 1,
        drift: 1,
        ledgerOver: 1,
        ledgerUnder: 0,
        noEvents: 0,
        noEventsDrift: 0,
      },
    ]);
  });
});
