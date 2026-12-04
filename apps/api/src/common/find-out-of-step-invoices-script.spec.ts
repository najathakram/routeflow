import { spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { pathToFileURL } from "url";

/**
 * B1659 PR-D (decision D-5): `apps/api/scripts/find-out-of-step-invoices.mjs` is read-only. Spawned, never imported into
 * Jest (it is ESM). `--apply` exits non-zero before connecting; the reads run inside the shared `runReadOnly` (a
 * read-only session, a transaction verified READ ONLY, ROLLBACK); there is no write call; output is ids and reasons.
 */
const API_DIR = path.resolve(__dirname, "../..");
const SCRIPT = path.resolve(API_DIR, "scripts/find-out-of-step-invoices.mjs");
const HREF = pathToFileURL(SCRIPT).href;
const SOURCE = fs.existsSync(SCRIPT) ? fs.readFileSync(SCRIPT, "utf8") : "";
const CODE_ONLY = SOURCE.split("\n")
  .filter((l) => !l.trim().startsWith("//"))
  .join("\n");

function run(body: string): any {
  const code = `import { checkArgs, findAll } from "${HREF}";\n${body}`;
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    encoding: "utf8",
    cwd: API_DIR,
  });
  if (res.status !== 0) throw new Error(res.stderr || `exit ${res.status}`);
  return JSON.parse(res.stdout);
}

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

  it("reads inside the shared read-only transaction, on a read-only session, and makes no write call", () => {
    expect(CODE_ONLY).toContain("runReadOnly(pool, db,");
    expect(CODE_ONLY).toContain('options: "-c default_transaction_read_only=on"');
    expect(CODE_ONLY).not.toMatch(
      /\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\s*\(/,
    );
    expect(CODE_ONLY).not.toMatch(/\$executeRaw|\$queryRawUnsafe|assertTestTenant/);
  });

  it("prints ids, statuses and reasons only, with counts by invoice status", () => {
    const out = run(`
const order = { orderId: "o-1", orderStatus: "DELIVERED", high: true, reasons: ["BROKEN_LINK"], invoices: [{ id: "i-1", status: "SENT", extra: "x" }], name: "Acme" };
const tx = { tenant: { findMany: async () => [{ id: "t-1" }] } };
console.log(JSON.stringify(await findAll(tx, { finder: async () => [order], excluded: ["SUSPENDED"] })));`);
    expect(out).toEqual({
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
  });
});
