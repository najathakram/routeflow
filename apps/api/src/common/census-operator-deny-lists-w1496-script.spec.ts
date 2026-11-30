import { spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { pathToFileURL } from "url";

/**
 * W-1496 T3a R8 / T9 (SA-1550 #8): the operator deny-list census (`apps/api/scripts/census-operator-deny-lists-w1496.mjs`). Spawned,
 * never imported into Jest (it is ESM). Pins that it can only read: no write call, no write SQL, a session forced read-only before any
 * query, and that nothing identifying (id, email, name, username, slug, tenant id) is selected or printed. The SQL runs against the
 * real schema in `src/auth/permissions/staff-roles.schema.db.spec.ts`.
 */
const API_DIR = path.resolve(__dirname, "../..");
const SCRIPT = path.resolve(API_DIR, "scripts/census-operator-deny-lists-w1496.mjs");
const HREF = pathToFileURL(SCRIPT).href;
const SOURCE = fs.readFileSync(SCRIPT, "utf8");
const CODE_ONLY = SOURCE.replace(/\/\*[\s\S]*?\*\//g, "")
  .split("\n")
  .filter((l) => !l.trim().startsWith("//"))
  .join("\n");

function run(body: string): any {
  const code = `
import { CENSUS_SQL, splitCensusSql, checkArgs, runCensus, classParams } from "${HREF}";
${body}
`;
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    encoding: "utf8",
    cwd: API_DIR,
  });
  if (res.status !== 0) throw new Error(res.stderr || `exit ${res.status}`);
  return JSON.parse(res.stdout);
}

describe("W-1496 T3a census script (operator deny lists)", () => {
  it("makes no write call: no create/update/upsert/delete/$executeRaw", () => {
    // the one legitimate `.update(` is the sha-256 of the embedded SQL
    const noHash = CODE_ONLY.replace(/createHash\("sha256"\)\.update\(/g, "hash(");
    expect(noHash).not.toMatch(
      /\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\s*\(/,
    );
    expect(CODE_ONLY).not.toMatch(/\$executeRaw|\$queryRawUnsafe/);
    expect(CODE_ONLY).not.toMatch(/PrismaClient/);
  });

  it("splits into Q1..Q5, every one SELECT only", () => {
    const qs = run(`console.log(JSON.stringify(splitCensusSql()));`);
    expect(qs.map((q: any) => q.name)).toEqual(["q1", "q2", "q3", "q4", "q5"]);
    for (const q of qs) {
      const code = q.sql.replace(/^--.*$/gm, "");
      expect(code).toMatch(/^\s*SELECT\b/);
      expect(code).not.toMatch(
        /\b(INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|TRUNCATE|GRANT|COPY|SET)\b/i,
      );
      expect(code.trim().endsWith(";")).toBe(true);
    }
  });

  it("selects counts and group names only: no id, email, name, username, slug or tenant id is a selected column", () => {
    const sqlCode = run(`console.log(JSON.stringify(CENSUS_SQL));`).replace(/^--.*$/gm, "");
    for (const line of sqlCode.split("\n")) {
      expect(line).not.toMatch(
        /^\s*(u|t|c)\.("?(id|email|username|name|slug|tenantId)"?)\s*(,|\s+AS\b|$)/i,
      );
    }
    // grouping is by the class / role / shape aliases, never by an identifying column
    expect(sqlCode).not.toMatch(/GROUP BY[^;]*\b(u\.id|email|username|slug|tenantId)\b/i);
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

  it("counts what SA-1550 #8 names: ORDERS denied, other shapes, non-operators, NULL tenant, nav layouts", () => {
    const sqlCode: string = run(`console.log(JSON.stringify(CENSUS_SQL));`);
    expect(sqlCode).toContain("'ORDERS' = ANY(");
    expect(sqlCode).toContain('"tenantId" IS NULL');
    expect(sqlCode).toContain("settings.navLayout");
    expect(sqlCode).toContain("is_operator");
    expect(sqlCode).toContain("string_agg(g");
  });

  it("prints only the JSON of the counts (no console.log of a row field by name)", () => {
    const logs = [...CODE_ONLY.matchAll(/console\.(log|error)\(([^;]*)\);/g)].map((m) => m[2]);
    for (const l of logs) expect(l).not.toMatch(/\.(id|email|username|name|tenantId|slug)\b/);
  });

  it("forces the session read-only first and refuses a session that stays writable", () => {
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

  it("runs each query inside BEGIN READ ONLY ... ROLLBACK, and no argument switches a write on", () => {
    const res = run(`
      const calls = [];
      const client = { query: async (q) => { calls.push(q.slice(0, 20));
        if (q === "SHOW transaction_read_only") return { rows: [{ transaction_read_only: "on" }] };
        return { rows: [] }; } };
      await runCensus(client);
      console.log(JSON.stringify({ calls, bad: checkArgs(["--apply"]), ok: checkArgs([]) }));`);
    expect(res.calls.filter((c: string) => c === "BEGIN READ ONLY")).toHaveLength(5);
    expect(res.calls.filter((c: string) => c === "ROLLBACK")).toHaveLength(5);
    expect(res.bad.ok).toBe(false);
    expect(res.ok.ok).toBe(true);
  });

  it("states its own usage line", () => {
    expect(SOURCE).toContain(
      "railway run --service postgres node apps/api/scripts/census-operator-deny-lists-w1496.mjs",
    );
  });
});
