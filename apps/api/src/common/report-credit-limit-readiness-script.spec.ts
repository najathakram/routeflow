import { spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { pathToFileURL } from "url";

/**
 * W-1963 C0: the owner-run, read-only, cross-tenant COUNTS-ONLY credit-limit readiness report. Script lane, no
 * database: the pure parts (QUERIES, runReport, formatReport) are driven through a fake client in a child process
 * (the script is an ES module), the guards by running the real script, the rest by source with comments blanked.
 * Placed here, not beside the script: script-spec-lane.spec.ts only routes `src/**\/*-script.spec.ts`.
 */
const API_DIR = path.resolve(__dirname, "../..");
const SCRIPT = path.resolve(API_DIR, "scripts/report-credit-limit-readiness.mjs");

// An unroutable host: if a guard ever fails to refuse first, the run errors loudly instead of reading anything.
const URL_FOR_GUARD = "postgresql://census:s3cret-pw@db.guard.invalid:5432/rf_census";

const cleanEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
  const env: Record<string, string | undefined> = { ...process.env, DATABASE_URL: "" };
  for (const k of [
    "POSTGRES_USER",
    "POSTGRES_PASSWORD",
    "POSTGRES_DB",
    "RAILWAY_TCP_PROXY_DOMAIN",
    "RAILWAY_TCP_PROXY_PORT",
  ])
    delete env[k];
  return { ...env, ...extra } as NodeJS.ProcessEnv;
};

/** Source with block and line comments blanked, so prose never counts. */
const code = (src: string) =>
  src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");

/** Runs `body` (module code with `m` = the script's exports) in a child; its stdout must be one JSON value. */
const probe = (body: string) => {
  const res = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import * as m from ${JSON.stringify(pathToFileURL(SCRIPT).href)};\n${body}`,
    ],
    { encoding: "utf8", cwd: API_DIR, env: cleanEnv() },
  );
  expect(res.stderr).toBe("");
  expect(res.status).toBe(0);
  return JSON.parse(res.stdout);
};

/** A fake pg client: answers by which table the SQL reads, and attaches identifying extras to EVERY row. */
const FAKE = `
const LEAK = { tenantId: "t-acme-123", slug: "acme-foods", name: "Acme Foods",
  customerId: "c-acme-9", invoiceId: "inv-acme-7", invoiceNumber: "INV-ACME-0007" };
const seen = [];
const exposureCalls = [];
const PRISMA = { tag: "fake-prisma" };
const DEPS = {
  prisma: PRISMA,
  loaders: {
    async loadAvailableCreditByCustomer(db, ids) {
      if (db !== PRISMA) throw new Error("wrong client");
      const total = { "c-L1": 50, "c-L2": 20, "c-L3": 0, "c-L4": 10 };
      return new Map(ids.map((id) => [id, { total: total[id] }]));
    },
    creditNoteRemaining(n, now) {
      if (n.status === "VOID") return 0;
      if (n.expiresAt && new Date(n.expiresAt) <= now) return 0;
      return Math.max(0, Number(n.amount) - Number(n.amountUsed));
    },
    async loadCreditExposure(db, id) {
      exposureCalls.push(id);
      return { counted: { "c-L1": 150, "c-L2": 100, "c-L4": 90.01 }[id] };
    },
  },
};
const client = {
  async query(sql) {
    seen.push(String(sql));
    const s = String(sql);
    if (/^\\s*SET /i.test(s)) return { rows: [] };
    if (s.includes('FROM "Tenant" t WHERE')) return { rows: [{ n: 10, ...LEAK }] };
    if (s.includes('FROM "SystemConfig"'))
      return { rows: [
        { key: "credit_limit.enforce_new_orders", bucket: "dark", n: 2, ...LEAK },
        { key: "credit_limit.enforce_new_orders", bucket: "true", n: 1, ...LEAK },
        { key: "credit_limit.enforce_new_orders", bucket: "ZZ-raw-unexpected", n: 3, ...LEAK },
        { key: "credit_limit.enforce_delivery", bucket: "true", n: 4, ...LEAK },
      ] };
    if (s.includes('FROM "PolicyValue"'))
      return { rows: [
        { value: "5000", n: 3, ...LEAK }, { value: "null", n: 2, ...LEAK },
        { value: "{\\"leak\\":\\"Acme Foods\\"}", n: 1, ...LEAK },
      ] };
    if (s.includes('FROM "CreditNote"'))
      return { rows: [
        { customer: "c-L1", amount: "40.00", amountUsed: "0.00", status: "ISSUED", expiresAt: null, ...LEAK },
        { customer: "c-L2", amount: "40.00", amountUsed: "0.00", status: "ISSUED", expiresAt: null, ...LEAK },
        { customer: "c-L3", amount: "40.00", amountUsed: "40.00", status: "APPLIED", expiresAt: null, ...LEAK },
        { customer: "c-L4", amount: "40.00", amountUsed: "0.00", status: "ISSUED", expiresAt: "2001-01-01T00:00:00Z", ...LEAK },
      ] };
    if (s.includes('a."legacyDocumentId" IS NOT NULL'))
      return { rows: [{ customer: "c-L1", ...LEAK }, { customer: "c-L5", ...LEAK }] };
    if (s.includes('AS "creditLimit"'))
      return { rows: ["c-L1", "c-L2", "c-L3", "c-L4"].map((customer) => ({ customer, creditLimit: "100.00", ...LEAK })) };
    if (s.includes('count(DISTINCT c."tenantId")')) return { rows: [{ customers: 41, tenants: 5, zeroLimit: 4, ...LEAK }] };
    if (s.includes('FROM "Invoice"')) return { rows: [
        { invoice: "inv-acme-7", total: "100.00", amount: "150.00", paymentStatus: "PAID", hasAdvance: true, ...LEAK },
        { invoice: "inv-acme-13", total: "100.00", amount: "120.00", paymentStatus: "PAID", hasAdvance: false, ...LEAK },
        { invoice: "inv-acme-14", total: "100.00", amount: "100.00", paymentStatus: "PAID", hasAdvance: true, ...LEAK },
        { invoice: "inv-acme-8", total: "100.00", amount: "60.00", paymentStatus: "PAID", ...LEAK },
        { invoice: "inv-acme-8", total: "100.00", amount: "40.00", paymentStatus: "PAID", ...LEAK },
        { invoice: "inv-acme-9", total: "100.00", amount: "30.00", paymentStatus: "PAID", ...LEAK },
        { invoice: "inv-acme-10", total: "100.00", amount: "500.00", paymentStatus: "PENDING", ...LEAK },
        { invoice: "inv-acme-11", total: "100.00", amount: "500.00", paymentStatus: "VOID", ...LEAK },
        { invoice: "inv-acme-12", total: "100.00", amount: null, paymentStatus: null, ...LEAK },
      ] };
    throw new Error("unexpected query: " + s);
  },
};
`;

describe("report-credit-limit-readiness (script lane)", () => {
  it("prints counts only: no tenant id, slug or name in the output", () => {
    const out = probe(`${FAKE}
      const report = await m.runReport(client, DEPS);
      console.log(JSON.stringify({ text: m.formatReport(report).join("\\n"), json: JSON.stringify(report) }));`);
    for (const form of [out.text, out.json]) {
      for (const leak of [
        "t-acme-123",
        "acme-foods",
        "Acme Foods",
        "c-acme-9",
        "inv-acme-7",
        "inv-acme-8",
        "inv-acme-10",
        "INV-ACME-0007",
        "ZZ-raw-unexpected",
        "leak",
      ])
        expect(form).not.toContain(leak);
    }
    // the expected counts: absent = tenants minus rows per key (10 - 6 = 4, 10 - 4 = 6)
    expect(out.text).toMatch(/enforce_new_orders.*absent.*\b4\b/);
    expect(out.text).toMatch(/enforce_new_orders.*dark.*\b2\b/);
    expect(out.text).toMatch(/enforce_delivery.*absent.*\b6\b/);
    expect(out.text).toMatch(/5000.*\b3\b/);
    expect(out.text).toMatch(/customers with a credit limit.*\b41\b/);
    expect(out.text).toMatch(/credit limit of 0.*\b4\b/);
    expect(JSON.parse(out.json).creditLimit.zeroLimit).toBe(4);
    expect(out.text).toMatch(/tenants with a credit limit.*\b5\b/);
    expect(out.text).toMatch(/overpaid.*\b2\b/);
    const parsed = JSON.parse(out.json);
    expect(parsed.invoices.overpaidOpen).toBe(2);
    // (g) only the overpaid invoice with an advance from its payment; the exactly-paid one with an advance is not
    expect(parsed.invoices.overpaidWithAdvance).toBe(1);
    // (e) three limit customers hold credit (L3 holds none); exactly at the limit (L2) is not over
    expect(parsed.creditOnAccount).toEqual({ withCredit: 3, overLimit: 1, openingAdvance: 3 });
    // (f): advances c-L1 and c-L5; notes c-L1 (again: counts once), c-L2; c-L3 used up and c-L4 expired add nothing
    expect(out.text).toMatch(/holding credit on account \(includes opening credit[^)]*\): 3/);
    expect(out.text).toMatch(/over their limit today: 1/);
    expect(out.text).toMatch(/opening credit: 3/);
    expect(out.text).toMatch(/with an advance from their payment: 1/);
    expect(out.text).not.toMatch(/c-L\d/);
  });

  it("buckets (a) as absent / dark / true / other and never echoes an unexpected raw value", () => {
    const rep = probe(`${FAKE}
      console.log(JSON.stringify(await m.runReport(client, DEPS)));`);
    expect(rep.systemConfig["credit_limit.enforce_new_orders"]).toEqual({
      absent: 4,
      dark: 2,
      true: 1,
      other: 3,
    });
    expect(rep.systemConfig["credit_limit.enforce_delivery"]).toEqual({
      absent: 6,
      dark: 0,
      true: 4,
      other: 0,
    });
    // (b) a stored non-number object is bucketed, a number and JSON null print as they are
    expect(rep.approvalThreshold).toEqual({ "5000": 3, null: 2, other: 1 });
  });

  it("issues only read statements, with the read-only session setting FIRST", () => {
    const seen: string[] = probe(`${FAKE}
      await m.runReport(client, DEPS);
      console.log(JSON.stringify(seen));`);
    expect(seen[0]).toBe("SET default_transaction_read_only = on");
    expect(seen[1]).toMatch(/^SET statement_timeout = '\d+s'$/);
    const WRITE =
      /\b(insert|update|delete|merge|alter|create|drop|truncate|grant|revoke|copy|call|do)\b/i;
    for (const sql of seen.slice(2)) {
      expect(sql).toMatch(/^\s*SELECT\b/i);
      expect(sql).not.toMatch(WRITE);
    }
    const queries: Record<string, string> = probe(`console.log(JSON.stringify(m.QUERIES));`);
    for (const sql of Object.values(queries)) expect(sql).not.toMatch(WRITE);
  });

  it("(e) calls the exposure loader only for limit customers holding credit, one at a time", () => {
    const calls = probe(`${FAKE}
      await m.runReport(client, DEPS);
      console.log(JSON.stringify(exposureCalls));`);
    expect(calls).toEqual(["c-L1", "c-L2", "c-L4"]);
  });

  it("the Prisma pool is read-only and capped, set on the pool config", () => {
    const cfg = probe(`console.log(JSON.stringify(m.readOnlyPoolConfig("postgresql://x")));`);
    expect(cfg.options).toBe("-c default_transaction_read_only=on -c statement_timeout=45s");
  });

  it("soft-deleted customers and tenants are excluded from every count query, opening invoices from (d)/(g)", () => {
    const q: Record<string, string> = probe(`console.log(JSON.stringify(m.QUERIES));`);
    for (const k of [
      "tenants",
      "systemConfig",
      "customers",
      "limitCustomers",
      "openingAdvance",
      "openingNotes",
      "invoices", // (d) and (g) share this query
    ])
      expect({ k, ok: /"deletedAt" IS (NOT )?NULL/.test(q[k]) }).toEqual({ k, ok: true });
    expect(q.customers).toContain('c."deletedAt" IS NULL');
    expect(q.invoices).toContain('i."legacyDocumentId" IS NULL');
    expect(q.invoices).toContain('c."deletedAt" IS NULL');
  });

  it("createPrismaPool builds the pool with the read-only config", () => {
    const got = probe(`
      class P { constructor(cfg) { this.cfg = cfg; } }
      console.log(JSON.stringify(m.createPrismaPool("postgresql://x", P).cfg));`);
    expect(got).toEqual({
      connectionString: "postgresql://x",
      options: "-c default_transaction_read_only=on -c statement_timeout=45s",
    });
    const c = code(fs.readFileSync(SCRIPT, "utf8"));
    expect(c).toMatch(/pool = createPrismaPool\(databaseUrl, Pool\)/);
  });

  it("an error prints its class and code only, never its message", () => {
    const line = probe(`
      const e = Object.assign(new Error("acme-secret-row"), { code: "22P02" });
      console.log(JSON.stringify(m.failureLine(e)));`);
    expect(line).toBe("Error (code 22P02)");
    expect(line).not.toContain("acme-secret-row");
    const c = code(fs.readFileSync(SCRIPT, "utf8"));
    expect(c).toMatch(/failureLine\(e\)/);
    expect(c).not.toMatch(/failed:", e\.message|\$\{e\.message\}.*failed/);
  });

  it("refuses with exit 2 when the compiled dist is missing, before any connection", () => {
    const res = spawnSync(process.execPath, [SCRIPT], {
      encoding: "utf8",
      cwd: API_DIR,
      env: cleanEnv({ DATABASE_URL: URL_FOR_GUARD, CLR_DIST_DIR: "/nonexistent-dist-dir" }),
    });
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("npm run build -w apps/api");
    expect(res.stdout).toBe("");
    expect(res.stderr).not.toMatch(/ENOTFOUND|ECONNREFUSED/);
  });

  it("source: no write keyword, session read-only, closes in finally, main only as entry point", () => {
    const c = code(fs.readFileSync(SCRIPT, "utf8"));
    expect(c).not.toMatch(
      /\b(INSERT|UPDATE|DELETE|MERGE|ALTER|CREATE|DROP|TRUNCATE|GRANT|REVOKE)\b/,
    );
    expect(c).not.toMatch(/\.(create|createMany|update|updateMany|delete|deleteMany|upsert)\(/);
    expect(c).toContain("default_transaction_read_only = on");
    expect(c).toContain("statement_timeout");
    expect(c).toContain("resolveReportDbUrl");
    expect(c).toMatch(/\$disconnect\(\)/);
    expect(c).toMatch(/finally\s*\{[\s\S]*client\.end\(\)/);
    expect(c).toMatch(/pathToFileURL\(process\.argv\[1\]\)\.href === import\.meta\.url/);
    for (const m of c.matchAll(/console\.log\(([^;]*)\);/g))
      expect(m[1]).not.toMatch(/\.slug|\.name|tenantId|customerId|invoiceNumber/);
  });

  it("refuses BEFORE connecting with exit 2 and no stack when no database url is configured", () => {
    const res = spawnSync(process.execPath, [SCRIPT], {
      encoding: "utf8",
      cwd: API_DIR,
      env: cleanEnv(),
    });
    expect(res.status).toBe(2);
    expect(res.stdout).toBe("");
    expect(res.stderr).not.toMatch(/\n\s+at /);
    expect(res.stderr).not.toMatch(/ENOTFOUND|ECONNREFUSED/);
  });

  it("with a url configured it prints the host and never the password", () => {
    // an unroutable host: the connect fails (exit 1) but the redacted target already went to stderr
    const res = spawnSync(process.execPath, [SCRIPT], {
      encoding: "utf8",
      cwd: API_DIR,
      env: cleanEnv({ DATABASE_URL: URL_FOR_GUARD, CLR_DIST_DIR: "/nonexistent-dist-dir" }),
      timeout: 30000,
    });
    expect(res.stderr).toContain("db.guard.invalid");
    expect(res.stderr).not.toContain("s3cret-pw");
    expect(res.stdout).toBe("");
  });
});
