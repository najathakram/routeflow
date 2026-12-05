import { spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { pathToFileURL } from "url";

/**
 * B1659 PR-D (decision D-5): `apps/api/scripts/find-out-of-step-invoices.mjs` is read-only. Spawned, never imported into
 * Jest (it is ESM). `--apply` exits non-zero before connecting; the run opens BEGIN TRANSACTION READ ONLY on a read-only
 * session, sends SELECT / SHOW only, and always ends with ROLLBACK; the judgement is the package predicate (passed in);
 * the output is ids, statuses and reasons.
 */
const API_DIR = path.resolve(__dirname, "../..");
const SCRIPT = path.resolve(API_DIR, "scripts/find-out-of-step-invoices.mjs");
const HREF = pathToFileURL(SCRIPT).href;
const SOURCE = fs.existsSync(SCRIPT) ? fs.readFileSync(SCRIPT, "utf8") : "";
const CODE_ONLY = SOURCE.split("\n")
  .filter((l) => !l.trim().startsWith("//"))
  .join("\n");

function run(body: string): any {
  const code = `import { checkArgs, runFinder } from "${HREF}";\n${body}`;
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    encoding: "utf8",
    cwd: API_DIR,
  });
  if (res.status !== 0) throw new Error(res.stderr || `exit ${res.status}`);
  return JSON.parse(res.stdout);
}

/** A client that records every statement and answers by the table it reads. */
const FAKE = `
const sent = [];
const client = { query: async (sql, params) => {
  sent.push(sql.trim().split(/\\s+/).slice(0, 4).join(" "));
  if (/^SHOW transaction_read_only/.test(sql)) return { rows: [{ transaction_read_only: RO }] };
  if (/FROM "Tenant"/.test(sql)) return { rows: [{ id: "t-1" }] };
  if (/FROM "Order" o WHERE/.test(sql)) return { rows: params[1] === "" ? [{ id: "o-1", status: "DELIVERED" }] : [] };
  if (/FROM "OrderItem"/.test(sql)) return { rows: [{ id: "l-1", orderId: "o-1", name: "Acme", qty: "2" }] };
  if (/FROM "Invoice" i LEFT JOIN/.test(sql)) return { rows: [{ invoiceId: "i-1", orderId: "o-1", status: "SENT", id: "ii-1", description: "Acme" }] };
  return { rows: [] };
} };
const judge = (order, invoices) => ({ high: true, findings: [{ code: "BROKEN_LINK" }, { code: "BROKEN_LINK" }] });
`;

describe("B1659 D-5 find-out-of-step-invoices script", () => {
  it("with --apply it exits non-zero before connecting", () => {
    const res = spawnSync(process.execPath, [SCRIPT, "--apply"], {
      encoding: "utf8",
      cwd: API_DIR,
      env: { ...process.env, REPORT_DATABASE_URL: "postgresql://x:y@127.0.0.1:1/none" },
    });
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("read-only: there is no --apply");
    expect(res.stderr).not.toContain("DB host");
  });

  it("refuses any other unknown or repeated argument", () => {
    const out = run(
      `console.log(JSON.stringify([["--fix"], ["--tenant=acme"], ["--tenant=123e4567-e89b-42d3-a456-426614174000"]].map((a) => checkArgs(a).ok)));`,
    );
    expect(out).toEqual([false, false, true]);
  });

  it("the run opens BEGIN TRANSACTION READ ONLY, reads only, rolls back, and prints ids and reasons", () => {
    const out = run(`const RO = "on";${FAKE}
const result = await runFinder(client, { judge });
console.log(JSON.stringify({ result, sent }));`);
    expect(out.sent[0]).toBe("SET default_transaction_read_only = on");
    expect(out.sent[1]).toBe("BEGIN TRANSACTION READ ONLY");
    expect(out.sent[out.sent.length - 1]).toBe("ROLLBACK");
    for (const s of out.sent.slice(2, -1)) expect(s).toMatch(/^(SELECT|SHOW)\b/);
    expect(out.result).toEqual({
      tenants: 1,
      orders: 1,
      invoicesByStatus: { SENT: 1 },
      list: [
        {
          tenantId: "t-1",
          orderId: "o-1",
          orderStatus: "DELIVERED",
          reasons: ["BROKEN_LINK"],
          invoices: [{ id: "i-1", status: "SENT" }],
        },
      ],
    });
    expect(JSON.stringify(out.result)).not.toContain("Acme");
  });

  it("a transaction that does not read READ ONLY stops with exit code 2 and still rolls back", () => {
    const out = run(`const RO = "off";${FAKE}
let code = null;
await runFinder(client, { judge }).catch((e) => (code = e.exitCode));
console.log(JSON.stringify({ code, last: sent[sent.length - 1] }));`);
    expect(out).toEqual({ code: 2, last: "ROLLBACK" });
  });

  it("judges with the package predicate and makes no write", () => {
    expect(CODE_ONLY).toContain('require("@routeflow/pricing")');
    expect(CODE_ONLY).toContain("judge: orderInvoiceMismatch");
    expect(CODE_ONLY).not.toMatch(/\b(INSERT|UPDATE|DELETE|UPSERT|TRUNCATE|ALTER|DROP)\b/);
    expect(CODE_ONLY).not.toMatch(/PrismaClient|\$executeRaw/);
  });
});
