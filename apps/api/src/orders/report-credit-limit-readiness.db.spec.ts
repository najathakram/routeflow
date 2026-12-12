/**
 * W-1963 C0, real Postgres: scripts/report-credit-limit-readiness.mjs driven as the real CLI (child process, --json)
 * against two throwaway approved test tenants (`qa-clr-<run>-a` / `-b`, assertTestTenant before any write).
 * The report is cross-tenant and the local database may hold other tenants, so the spec runs it once BEFORE seeding
 * and once AFTER and asserts the DELTAS of the counts.
 *
 * Fixture (a / b):
 *   SystemConfig credit_limit.enforce_new_orders  "dark" / "weird-value";  credit_limit.enforce_delivery "true" / none
 *   PolicyValue  credit.approvalThreshold  500 / JSON null (both active)
 *   Customer     with a creditLimit (a) / without (b)
 *   Invoice (a, SENT): overpaid by one PAID payment above total / exactly paid / only a PENDING payment
 * Runs only under `npm run local:test:db`.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const SCRIPT = path.resolve(__dirname, "../../scripts/report-credit-limit-readiness.mjs");
const RUN = randomUUID().slice(0, 8);
const SPEC = "report-credit-limit-readiness.db.spec.ts";
const NEW = "credit_limit.enforce_new_orders";
const DELIVERY = "credit_limit.enforce_delivery";

describeDb("credit-limit readiness report (W-1963 C0), real Postgres, through the script", () => {
  let pool: Pool;
  let prisma: PrismaClient;
  let url: string;
  const tenantIds: string[] = [];
  const slugs = [`qa-clr-${RUN}-a`, `qa-clr-${RUN}-b`];
  const seededIds: string[] = [];

  const report = () => {
    const env: Record<string, string | undefined> = { ...process.env, DATABASE_URL: url };
    for (const k of ["RAILWAY_TCP_PROXY_DOMAIN", "RAILWAY_TCP_PROXY_PORT"]) delete env[k];
    const res = spawnSync(process.execPath, [SCRIPT, "--json"], {
      env: env as NodeJS.ProcessEnv,
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    return { out: res.stdout, rep: JSON.parse(res.stdout) };
  };
  let before: ReturnType<typeof report>;

  beforeAll(async () => {
    url = requireLocalDatabaseUrl();
    pool = new Pool({ connectionString: url });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
    slugs.forEach((s) => assertTestTenant(s, SPEC)); // before ANY write
    before = report();
    for (const s of slugs) {
      const t = await prisma.tenant.create({ data: { slug: s, name: `Acme CLR ${s}` } });
      tenantIds.push(t.id);
    }
    const [a, b] = tenantIds;
    await prisma.systemConfig.createMany({
      data: [
        { tenantId: a, key: NEW, value: "dark" },
        { tenantId: b, key: NEW, value: "weird-value" },
        { tenantId: a, key: DELIVERY, value: "true" },
      ],
    });
    const policy = (tenantId: string, value: unknown) => ({
      tenantId,
      key: "credit.approvalThreshold",
      scopeType: "TENANT" as const,
      value: value as never,
      reason: "qa-clr",
    });
    await prisma.policyValue.create({ data: policy(a, 500) });
    await prisma.policyValue.create({ data: policy(b, null) });

    const customers: string[] = [];
    for (const [i, tenantId] of tenantIds.entries()) {
      const user = await prisma.user.create({
        data: {
          email: `clr-${i}-${RUN}@example.test`,
          username: `clr-${i}-${RUN}`,
          role: "CUSTOMER",
          tenantId,
        },
      });
      const c = await prisma.customer.create({
        data: {
          userId: user.id,
          businessName: `Acme CLR customer ${i}`,
          contactName: "T",
          tenantId,
          ...(i === 0 ? { creditLimit: "1000.00" } : {}),
        },
      });
      customers.push(c.id);
    }
    const invoice = async (n: string, payment: { amount: string; status: "PAID" | "PENDING" }) => {
      const inv = await prisma.invoice.create({
        data: {
          tenantId: a,
          customerId: customers[0],
          invoiceNumber: `CLR-${RUN}-${n}`,
          status: "SENT",
          subtotal: "100.00",
          total: "100.00",
        },
      });
      await prisma.invoicePayment.create({
        data: { invoiceId: inv.id, tenantId: a, method: "CASH", ...payment },
      });
      seededIds.push(inv.id, `CLR-${RUN}-${n}`);
    };
    await invoice("over", { amount: "130.00", status: "PAID" });
    await invoice("exact", { amount: "100.00", status: "PAID" });
    await invoice("pending", { amount: "500.00", status: "PENDING" });
    seededIds.push(...tenantIds, ...customers);
  }, 120_000);

  afterAll(async () => {
    const t = { in: tenantIds };
    await prisma?.invoicePayment.deleteMany({ where: { tenantId: t } });
    await prisma?.invoice.deleteMany({ where: { tenantId: t } });
    await prisma?.customer.deleteMany({ where: { tenantId: t } });
    await prisma?.user.deleteMany({ where: { tenantId: t } });
    await prisma?.policyValue.deleteMany({ where: { tenantId: t } });
    await prisma?.systemConfig.deleteMany({ where: { tenantId: t } });
    await prisma?.tenant.deleteMany({ where: { id: t } });
    await prisma?.$disconnect();
    await pool?.end();
  });

  it("moves each count by exactly the seeded rows", () => {
    const after = report();
    const d = (x: number | undefined, y: number | undefined) => (x ?? 0) - (y ?? 0);
    const b = before.rep;
    const r = after.rep;
    expect(d(r.tenants, b.tenants)).toBe(2);
    for (const [key, delta] of [
      [NEW, { absent: 0, dark: 1, true: 0, other: 1 }],
      [DELIVERY, { absent: 1, dark: 0, true: 1, other: 0 }],
    ] as const)
      for (const bucket of ["absent", "dark", "true", "other"] as const)
        expect({
          key,
          bucket,
          n: d(r.systemConfig[key][bucket], b.systemConfig[key][bucket]),
        }).toEqual({ key, bucket, n: delta[bucket] });
    expect(d(r.approvalThreshold["500"], b.approvalThreshold["500"])).toBe(1);
    expect(d(r.approvalThreshold["null"], b.approvalThreshold["null"])).toBe(1);
    expect(d(r.creditLimit.customers, b.creditLimit.customers)).toBe(1);
    expect(d(r.creditLimit.tenants, b.creditLimit.tenants)).toBe(1);
    // only the overpaid invoice counts: exactly paid is not over, a PENDING payment is not money taken
    expect(d(r.invoices.overpaidOpen, b.invoices.overpaidOpen)).toBe(1);
  });

  it("prints none of the seeded slugs, names or ids", () => {
    const text = report().out;
    for (const needle of [...slugs, ...seededIds, "Acme CLR", `clr-0-${RUN}`, RUN])
      expect(text).not.toContain(needle);
  });
});
