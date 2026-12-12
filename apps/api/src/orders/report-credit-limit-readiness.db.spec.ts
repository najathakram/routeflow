/**
 * W-1963 C0, real Postgres: scripts/report-credit-limit-readiness.mjs driven as the real CLI (child process, --json)
 * against two throwaway approved test tenants (`qa-clr-<run>-a` / `-b`, assertTestTenant before any write).
 * The report is cross-tenant and the local database may hold other tenants, so the spec runs it once BEFORE seeding
 * and once AFTER and asserts the DELTAS of the counts.
 *
 * Fixture (a / b):
 *   SystemConfig credit_limit.enforce_new_orders  "dark" / "weird-value";  credit_limit.enforce_delivery "true" / none
 *   PolicyValue  credit.approvalThreshold  500 / JSON null (both active)
 *   Customer     with a creditLimit (a; plus X, Y and Z below, so +4 customers, still 1 tenant) / without (b)
 *   Invoice (a, SENT): overpaid by one PAID payment above total / exactly paid / only a PENDING payment
 *   (c) Z: limit 0.00 (counts as a customer with a limit, zeroLimit +1; no credit, so e is unchanged).
 *   (e) X: limit 100, an open SENT invoice of 500 (over its limit) and a 50 advance sourced from a PAID payment
 *       (spendable); Y: limit 100 and an OPENING advance (marker set, balance 25), no exposure. The first (a)
 *       customer ALSO holds credit: the (g) advance (30, sourced from the overpaid invoice's PAID payment).
 *       So e.credit = +3 (X, Y, the (a) customer), e.overLimit = +1 (X only), f = +1 (Y only: the other two
 *       advances carry no marker), g = +1 (the overpaid invoice with an advance from its payment; the exactly-paid
 *       and PENDING ones have none).
 * Runs only under `npm run local:test:db`. FIRST run `npm run build -w apps/api` (the script imports the two
 * credit loaders from dist/ and refuses with exit 2 without it).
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
    const invoice = async (
      n: string,
      payment: { amount: string; status: "PAID" | "PENDING" } | null,
      o: { customerId?: string; status?: "SENT" | "PAID"; total?: string } = {},
    ) => {
      const total = o.total ?? "100.00";
      const inv = await prisma.invoice.create({
        data: {
          tenantId: a,
          customerId: o.customerId ?? customers[0],
          invoiceNumber: `CLR-${RUN}-${n}`,
          status: o.status ?? "SENT",
          subtotal: total,
          total,
        },
      });
      const pay = payment
        ? await prisma.invoicePayment.create({
            data: { invoiceId: inv.id, tenantId: a, method: "CASH", ...payment },
          })
        : null;
      seededIds.push(inv.id, `CLR-${RUN}-${n}`);
      if (pay) seededIds.push(pay.id);
      return pay;
    };
    const advance = async (customerId: string, balance: string, extra: Record<string, string>) => {
      const adv = await prisma.advancePayment.create({
        data: { customerId, tenantId: a, amount: balance, balance, method: "CASH", ...extra },
      });
      seededIds.push(adv.id);
    };
    const over = await invoice("over", { amount: "130.00", status: "PAID" });
    await invoice("exact", { amount: "100.00", status: "PAID" });
    await invoice("pending", { amount: "500.00", status: "PENDING" });
    // (g): an advance sourced from the overpaid invoice's own PAID payment (a customer WITH a limit => counts in e)
    await advance(customers[0], "30.00", { sourcePaymentId: over!.id });

    // (e) X: confirmed (PAID-sourced) advance, plus an open invoice far above its limit of 100
    const mk = async (tag: string, creditLimit: string) => {
      const user = await prisma.user.create({
        data: {
          email: `clr-${tag}-${RUN}@example.test`,
          username: `clr-${tag}-${RUN}`,
          role: "CUSTOMER",
          tenantId: a,
        },
      });
      const c = await prisma.customer.create({
        data: {
          userId: user.id,
          businessName: `Acme CLR ${tag}`,
          contactName: "T",
          tenantId: a,
          creditLimit,
        },
      });
      seededIds.push(c.id);
      return c.id;
    };
    const x = await mk("x", "100.00");
    await invoice("x-open", null, { customerId: x, total: "500.00" });
    const src = await invoice(
      "x-src",
      { amount: "100.00", status: "PAID" },
      { customerId: x, status: "PAID", total: "50.00" },
    );
    await advance(x, "50.00", { sourcePaymentId: src!.id });
    // (f) Y: an OPENING advance (marker set), balance > 0, no exposure
    // (c) Z: a limit of 0 is still a limit: counted in customers-with-a-limit AND in zeroLimit; holds no credit
    await mk("z", "0.00");
    const y = await mk("y", "100.00");
    await advance(y, "25.00", { legacyDocumentId: `clr-open-${RUN}` });
    seededIds.push(...tenantIds, ...customers);
  }, 120_000);

  afterAll(async () => {
    const t = { in: tenantIds };
    await prisma?.advancePayment.deleteMany({ where: { tenantId: t } });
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
    expect(d(r.creditLimit.customers, b.creditLimit.customers)).toBe(4); // (a) customer, X, Y, Z
    expect(d(r.creditLimit.zeroLimit, b.creditLimit.zeroLimit)).toBe(1); // Z only
    expect(d(r.creditLimit.tenants, b.creditLimit.tenants)).toBe(1);
    // (d): only the overpaid invoice counts: exactly paid is not over, a PENDING payment is not money taken
    expect(d(r.invoices.overpaidOpen, b.invoices.overpaidOpen)).toBe(1);
    const c = (x: { creditOnAccount: Record<string, number> }, k: string) =>
      x.creditOnAccount[k] ?? 0;
    expect(c(r, "withCredit") - c(b, "withCredit")).toBe(3); // X, Y, and the (a) customer with the (g) advance
    expect(c(r, "overLimit") - c(b, "overLimit")).toBe(1); // X only
    expect(c(r, "openingAdvance") - c(b, "openingAdvance")).toBe(1); // Y only
    expect(d(r.invoices.overpaidWithAdvance, b.invoices.overpaidWithAdvance)).toBe(1); // (g)
  });

  it("prints none of the seeded slugs, names or ids", () => {
    const text = report().out;
    for (const needle of [...slugs, ...seededIds, "Acme CLR", `clr-0-${RUN}`, RUN])
      expect(text).not.toContain(needle);
  });
});
