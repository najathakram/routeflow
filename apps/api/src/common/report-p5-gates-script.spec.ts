import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

// R-1711 (decision.md N5) - apps/api/scripts/report-p5-gates.mjs: the owner's read-only prod script whose two counts
// gate PR-2 (half-save footprint) and PR-3p (over-delivery). No write path, the house finder judges, stdout is totals only.

const API_DIR = path.resolve(__dirname, "../..");
const SCRIPT = path.resolve(API_DIR, "scripts/report-p5-gates.mjs");
const source = fs.readFileSync(SCRIPT, "utf8");
const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const ID = "123e4567-e89b-42d3-a456-426614174000";

const HEADER =
  "READ-ONLY, ALL TENANTS: no write path exists; the session and transaction are proved read-only and rolled back; assertTestTenant governs writes and is not applicable.";

/** A child with no database and no platform variables: nothing it does can reach a server. */
function node(args: string[], input?: string) {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of Object.keys(env))
    if (/^(DATABASE_URL|REPORT_DATABASE_URL|RAILWAY_|PG)/.test(k)) delete env[k];
  return spawnSync(process.execPath, args, {
    cwd: API_DIR,
    encoding: "utf8",
    timeout: 60_000,
    env,
    input,
  });
}

function runModule(js: string) {
  const r = node([
    "--input-type=module",
    "-e",
    `import * as m from ${JSON.stringify(pathToFileURL(SCRIPT).href)}; ${js}`,
  ]);
  expect(r.stderr).toBe("");
  expect(r.status).toBe(0);
  return JSON.parse(r.stdout.trim());
}

describe("report-p5-gates.mjs", () => {
  it("carries the exact READ-ONLY, ALL TENANTS header, in the file and as the printed first line", () => {
    const flat = source.replace(/\/\/\s?/g, "").replace(/\s+/g, " ");
    expect(flat).toContain(HEADER);
    expect(runModule("console.log(JSON.stringify(m.HEADER))")).toBe(HEADER);
  });

  it("has no write path: no UPDATE, INSERT or DELETE and no $executeRaw anywhere in the file", () => {
    expect(source).not.toMatch(/\b(UPDATE|INSERT|DELETE)\b/);
    expect(source).not.toMatch(/\$executeRaw/);
    expect(code).not.toMatch(
      /\.(update|updateMany|upsert|create|createMany|delete|deleteMany)\s*\(/,
    );
    // assertTestTenant governs writes and is not applicable: it is named in the header and never called
    expect(code).not.toMatch(/assertTestTenant\s*\(/);
  });

  it("reuses the read-only harness and the shared report URL resolution; the finder is the compiled one", () => {
    expect(code).toMatch(
      /import \{[^}]*\bresolveReportDbUrl\b[^}]*\} from "\.\/lib\/report-db-url\.mjs"/,
    );
    for (const name of ["runReadOnly", "guardTarget", "targetOf"])
      expect(code).toMatch(
        new RegExp(`import \\{[^}]*\\b${name}\\b[^}]*\\} from "\\./report-low-stock-digest\\.mjs"`),
      );
    expect(code).toContain("runReadOnly(pool, db");
    expect(code).toContain('"dist", "invoices", "out-of-step-finder.js"');
    expect(code).toContain("findOutOfStepOrders");
    // never an SQL twin of the predicate: the file does not import or name it
    expect(code).not.toMatch(/orderInvoiceMismatch|@routeflow\/pricing/);
  });

  it("--self-test runs with no database and passes", () => {
    const r = node([SCRIPT, "--self-test"]);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("self-test ok");
  });

  it("refuses a write flag, an unknown argument and a repeated --target-host, exit 2, before any connection", () => {
    for (const bad of [
      ["--write"],
      ["--apply"],
      ["--tenant=" + ID],
      ["--target-host=a", "--target-host=b"],
    ]) {
      const r = node([SCRIPT, ...bad]);
      expect(r.status).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.stderr).toMatch(/report-p5-gates:/);
    }
  });

  it("with no database configured it stops without a connection (exit 2) and prints no ids", () => {
    const r = node([SCRIPT]);
    expect(r.status).toBe(2);
    expect(r.stdout).toBe("");
    expect(UUID.test(r.stderr)).toBe(false);
  });

  it("the totals text prints totals only: no UUID, the header first, the gates named", () => {
    const text: string[] = runModule(`
      const r = {
        overDelivery: { lines: 2, orders: 1, tenants: 1, allStatusLines: 3, allStatusOrders: 2,
          perTenant: [{ tenantId: ${JSON.stringify(ID)}, lines: 2, orders: 1, orderIds: [${JSON.stringify(ID)}] }] },
        halfSave: { candidates: 4, judged: 4, noTenant: 0, kept: 1, byCode: { COUNTER_DRIFT: 1, DELIVERED_UNBILLED: 2 },
          deliveredUnbilledOnly: 1,
          perTenant: [{ tenantId: ${JSON.stringify(ID)}, orders: [{ orderId: ${JSON.stringify(ID)}, reasons: ["COUNTER_DRIFT"] }] }] },
      };
      console.log(JSON.stringify(m.formatTotals(r)));
    `);
    const joined = text.join("\n");
    expect(text[0]).toBe(HEADER);
    expect(UUID.test(joined)).toBe(false);
    expect(joined).toContain("GATE PR-3p");
    expect(joined).toContain("GATE PR-2");
    expect(joined).toContain("COUNTER_DRIFT 1");
  });

  it("Read 1 sums the per-business rows; the SQL is read-only and over DELIVERED, non-cancelled lines past qty", () => {
    const out = runModule(`
      const seen = [];
      const db = { $queryRawUnsafe: async (sql) => {
        seen.push(sql);
        return /o\\.status = 'DELIVERED'/.test(sql)
          ? [{ tenantId: "t1", lines: 2, orders: 1, orderIds: ["a"] }, { tenantId: "t2", lines: 1, orders: 1, orderIds: ["b"] }]
          : [{ tenantId: "t1", lines: 2, orders: 1, orderIds: ["a"] }, { tenantId: "t2", lines: 1, orders: 1, orderIds: ["b"] }, { tenantId: "t3", lines: 4, orders: 2, orderIds: ["c", "d"] }];
      } };
      const r = await m.readOverDelivery(db);
      console.log(JSON.stringify({ r, seen }));
    `);
    expect(out.r).toMatchObject({
      lines: 3,
      orders: 2,
      tenants: 2,
      allStatusLines: 7,
      allStatusOrders: 4,
    });
    expect(out.seen).toHaveLength(2);
    for (const sql of out.seen as string[]) {
      expect(sql.trim()).toMatch(/^SELECT/);
      expect(sql).toContain(`oi."deliveredQty" > oi.qty + 0.0005`);
      expect(sql).toContain(`oi.status <> 'CANCELLED'`);
    }
    expect(out.seen[0]).toContain("o.status = 'DELIVERED'");
    expect(out.seen[1]).not.toContain("o.status = 'DELIVERED'");
  });

  it("Read 2 keeps COUNTER_DRIFT and OVER_BILLED orders judged by the finder, counts DELIVERED_UNBILLED apart, never judges in SQL", () => {
    const out = runModule(`
      const queries = [];
      const db = { $queryRawUnsafe: async (sql) => {
        queries.push(sql);
        return [
          { tenantId: "t1", id: "o1" }, { tenantId: "t1", id: "o2" }, { tenantId: "t1", id: "o3" },
          { tenantId: "t2", id: "o4" }, { tenantId: null, id: "o5" },
        ];
      } };
      const verdict = { o1: ["COUNTER_DRIFT", "BROKEN_LINK"], o2: ["DELIVERED_UNBILLED"], o3: null, o4: ["OVER_BILLED"] };
      const calls = [];
      // t1 has two pages (cursor "o2" after the first); an order that is not a candidate (x9) is never counted
      const pages = { t1: { first: ["o1", "o2", "x9"], second: ["o3"] }, t2: { first: ["o4"], second: [] } };
      const finder = async (_db, tenantId, opts) => {
        calls.push([tenantId, opts.after ?? null, opts.onlyHigh, opts.orderId ?? null]);
        const ids = (opts.after ? pages[tenantId].second : pages[tenantId].first);
        const found = ids.filter((id) => id === "x9" || verdict[id]).map((id) => ({ orderId: id, reasons: verdict[id] ?? ["COUNTER_DRIFT"] }));
        const next = !opts.after && pages[tenantId].second.length ? "o2" : null;
        return { found, next };
      };
      const r = await m.readHalfSave(db, finder);
      console.log(JSON.stringify({ r, calls, queries }));
    `);
    expect(out.r).toMatchObject({
      candidates: 5,
      judged: 4,
      noTenant: 1,
      kept: 2,
      deliveredUnbilledOnly: 1,
      byCode: { COUNTER_DRIFT: 1, BROKEN_LINK: 1, DELIVERED_UNBILLED: 1, OVER_BILLED: 1 },
    });
    expect(out.r.perTenant).toEqual([
      { tenantId: "t1", orders: [{ orderId: "o1", reasons: ["BROKEN_LINK", "COUNTER_DRIFT"] }] },
      { tenantId: "t2", orders: [{ orderId: "o4", reasons: ["OVER_BILLED"] }] },
    ]);
    // paged per tenant (one call per page, never one per order), every finding kept (onlyHigh false), tenant explicit
    expect(out.calls).toEqual([
      ["t1", null, false, null],
      ["t1", "o2", false, null],
      ["t2", null, false, null],
    ]);
    expect(out.queries).toHaveLength(1);
    expect(out.queries[0].trim()).toMatch(/^SELECT/);
    expect(out.queries[0]).toContain(`i."updatedAt"`);
    expect(out.queries[0]).toContain(`"OrderRevision"`);
  });

  it("the report file is local-assets/reports/p5-gates-<UTC date>.json and holds ids only", () => {
    const out = runModule(`
      const at = new Date("2026-12-05T01:02:03Z");
      console.log(JSON.stringify({ p: m.reportFilePath(at).replace(/\\\\/g, "/"), body: m.fileBody({ overDelivery: { orderIds: ["x"] }, halfSave: { kept: 0 } }, at) }));
    `);
    expect(out.p).toMatch(/\/local-assets\/reports\/p5-gates-2026-12-05\.json$/);
    expect(out.body.runAt).toBe("2026-12-05T01:02:03.000Z");
    expect(out.body.note).toMatch(/ids only/);
  });
});
