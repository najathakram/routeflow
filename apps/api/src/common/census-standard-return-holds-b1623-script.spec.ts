import { spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { pathToFileURL } from "url";

/**
 * B1623 owner box 2 evidence: the standard-return holds census (`apps/api/scripts/census-standard-return-holds-b1623.mjs`). Spawned,
 * never imported into Jest (it is ESM). Pins that it can only read: no write call, no write SQL, a session forced read-only before any
 * query, each query inside BEGIN READ ONLY ... ROLLBACK, and that nothing identifying (id, order id, tenant id, slug, name, email,
 * invoice or return number) is a selected column. Distinct counts of ids are numbers and are allowed.
 */
const API_DIR = path.resolve(__dirname, "../..");
const SCRIPT = path.resolve(API_DIR, "scripts/census-standard-return-holds-b1623.mjs");
const HREF = pathToFileURL(SCRIPT).href;
const SOURCE = fs.existsSync(SCRIPT) ? fs.readFileSync(SCRIPT, "utf8") : "";
const CODE_ONLY = SOURCE.replace(/\/\*[\s\S]*?\*\//g, "")
  .split("\n")
  .filter((l) => !l.trim().startsWith("//"))
  .join("\n");

function run(body: string): any {
  const code = `
import { CENSUS_SQL, CENSUS_SQL_SHA256, splitCensusSql, checkArgs, runCensus, classParams } from "${HREF}";
${body}
`;
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    encoding: "utf8",
    cwd: API_DIR,
  });
  if (res.status !== 0) throw new Error(res.stderr || `exit ${res.status}`);
  return JSON.parse(res.stdout);
}

/** The select list of one statement: the text between its first SELECT and the FROM at line start. */
function selectList(sql: string): string[] {
  const code = sql.replace(/^--.*$/gm, "");
  const m = /^\s*SELECT\b([\s\S]*?)^FROM\b/m.exec(code);
  return (m?.[1] ?? "").split("\n").filter((l) => l.trim().length > 0);
}

describe("B1623 census script (standard-return holds)", () => {
  it("exists and states its own usage line", () => {
    expect(SOURCE).toContain(
      "railway run --service postgres node apps/api/scripts/census-standard-return-holds-b1623.mjs",
    );
  });

  it("makes no write call: no create/update/upsert/delete/$executeRaw", () => {
    // the one legitimate `.update(` is the sha-256 of the embedded SQL
    const noHash = CODE_ONLY.replace(/createHash\("sha256"\)\.update\(/g, "hash(");
    expect(noHash).not.toMatch(
      /\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\s*\(/,
    );
    expect(CODE_ONLY).not.toMatch(/\$executeRaw|\$queryRawUnsafe/);
    expect(CODE_ONLY).not.toMatch(/PrismaClient/);
  });

  it("splits into exactly Q1 and Q2, both SELECT only", () => {
    const qs = run(`console.log(JSON.stringify(splitCensusSql()));`);
    expect(qs.map((q: any) => q.name)).toEqual(["q1", "q2"]);
    for (const q of qs) {
      const code = q.sql.replace(/^--.*$/gm, "");
      expect(code).toMatch(/^\s*SELECT\b/);
      expect(code).not.toMatch(
        /\b(INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|TRUNCATE|GRANT|COPY|SET)\b/i,
      );
      expect(code.trim().endsWith(";")).toBe(true);
      // both statements take the same two class parameters
      expect(code).toContain("$1::text[]");
      expect(code).toContain("$2::text");
    }
  });

  it("selects counts and enum names only: no identifying column is an output (a distinct count of one is a number)", () => {
    const qs = run(`console.log(JSON.stringify(splitCensusSql()));`);
    for (const q of qs) {
      const list = selectList(q.sql);
      expect(list.length).toBeGreaterThan(0);
      for (const line of list) {
        expect(line).not.toMatch(
          /^\s*[a-z]+\.("?(id|orderId|tenantId|slug|name|email|number|returnNumber|invoiceNumber)"?)\s*(,|\s+AS\b|$)/i,
        );
      }
      // grouping is by output position (the class and enum columns), never by an identifying column
      expect(q.sql).toMatch(/GROUP BY \d+(, \d+)*\s/);
    }
  });

  it("counts what the B1623 doors name: live STANDARD returns, REFUSED orders, undelivered lines, DRAFT invoices, live quantity credits", () => {
    const sql: string = run(`console.log(JSON.stringify(CENSUS_SQL));`);
    expect(sql).toContain("r.kind = 'STANDARD'");
    expect(sql).toContain("r.status NOT IN ('REJECTED','CANCELLED')");
    expect(sql).toContain("o.status = 'REFUSED'");
    expect(sql).toContain('li."deliveredQty" = 0');
    expect(sql).toContain("i.status = 'DRAFT'");
    expect(sql).toContain("c.status <> 'VOID' AND ci.qty > 0");
    expect(sql).toContain('ri."sourceInvoiceItemId" = ii.id');
    expect(sql).toContain("i.status NOT IN ('VOID','WRITTEN_OFF')");
    // R-1460: Q2 also admits a money-only credit note item and counts it apart (box 2's A minus C)
    const q2: string = run(
      `console.log(JSON.stringify(splitCensusSql().find((q) => q.name === "q2").sql));`,
    );
    expect(q2).toContain("(ci.qty > 0 OR ci.amount > 0)");
    expect(q2).toMatch(/\) AS money_only,/);
  });

  it("classifies test tenants with scripts/lib/test-tenants.cjs (parameters), not a copy of the list", () => {
    const [slugs, pattern] = run(`console.log(JSON.stringify(classParams()));`);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const {
      TEST_TENANT_SLUGS,
      TEST_TENANT_PATTERN,
    } = require("../../../../scripts/lib/test-tenants.cjs");
    expect(slugs).toEqual([...TEST_TENANT_SLUGS]);
    expect(pattern).toBe(TEST_TENANT_PATTERN.source);
    expect(SOURCE).not.toMatch(/routeflow-demo|e2e-routeflow/);
  });

  it("prints only the JSON of the counts (no console.log of a row field by name)", () => {
    const logs = [...CODE_ONLY.matchAll(/console\.(log|error)\(([^;]*)\);/g)].map((m) => m[2]);
    for (const l of logs) expect(l).not.toMatch(/\.(id|email|name|tenantId|orderId|slug)\b/);
  });

  it("forces the session read-only first and refuses a session that stays writable (exit 2)", () => {
    const res = run(`
      const calls = [];
      const client = { query: async (q) => { calls.push(q);
        if (q === "SHOW transaction_read_only") return { rows: [{ transaction_read_only: "off" }] };
        return { rows: [] }; } };
      let err = null;
      try { await runCensus(client); } catch (e) { err = { m: e.message, c: e.exitCode }; }
      console.log(JSON.stringify({ calls, err }));`);
    expect(res.calls[0]).toBe("SET default_transaction_read_only = on");
    expect(res.err).toEqual({ m: "session is not read-only", c: 2 });
    expect(res.calls).toHaveLength(2);
  });

  it("runs each query inside BEGIN READ ONLY ... ROLLBACK with the class parameters, and no argument switches a write on", () => {
    const res = run(`
      const calls = [];
      const client = { query: async (q, params) => { calls.push({ q: q.slice(0, 20), n: params ? params.length : 0 });
        if (q === "SHOW transaction_read_only") return { rows: [{ transaction_read_only: "on" }] };
        return { rows: [] }; } };
      const out = await runCensus(client);
      console.log(JSON.stringify({ calls, keys: Object.keys(out), sha: out.spec.sqlSha256 === CENSUS_SQL_SHA256,
        bad: checkArgs(["--apply"]), big: checkArgs(["--timeout-s=1801"]), ok: checkArgs(["--timeout-s=30"]) }));`);
    const qs = res.calls.map((c: any) => c.q);
    expect(qs.filter((c: string) => c === "BEGIN READ ONLY")).toHaveLength(2);
    expect(qs.filter((c: string) => c === "ROLLBACK")).toHaveLength(2);
    expect(res.calls.filter((c: any) => c.q.startsWith("-- Q")).map((c: any) => c.n)).toEqual([
      2, 2,
    ]);
    expect(res.keys).toEqual(expect.arrayContaining(["spec", "timingMs", "q1", "q2"]));
    expect(res.sha).toBe(true);
    expect(res.bad.ok).toBe(false);
    expect(res.big.ok).toBe(false);
    expect(res.ok).toEqual({ ok: true, timeoutS: 30 });
  });

  it("a connect error prints only the error code, never a host or message", () => {
    const res = spawnSync(process.execPath, [SCRIPT], {
      encoding: "utf8",
      cwd: API_DIR,
      env: { ...process.env, DATABASE_URL: "postgresql://u:p@127.0.0.1:1/none" },
    });
    expect(res.status).toBe(1);
    const line = res.stderr.split("\n").find((l) => l.includes("connect failed")) ?? "";
    expect(line).toMatch(/^census-standard-return-holds-b1623: connect failed \(\w+\)$/);
    expect(line).not.toMatch(/127\.0\.0\.1|ECONNREFUSED connect|address/i);
  });
});
