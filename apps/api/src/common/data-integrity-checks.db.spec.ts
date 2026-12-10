/**
 * W-1505 PR1 (real Postgres): the three new checks of `scripts/data-integrity-report.mjs`, one firing row and one clean row each.
 *
 *   invoice-partial-status-drift     a PARTIAL invoice with no confirmed payment fires; one with a part payment is clean
 *   payment-group-mixed-tenant       a payment group whose rows sit in two tenants fires (in BOTH tenants' runs); a one-tenant group is clean
 *   buyer-request-group-overapplied  an APPROVED cash request whose group applied more than its amount fires; an APPROVED request
 *                                    applied exactly, and a SETTLED card request (it records what Stripe charged), are clean
 *
 *   payment-unrecorded              (W-1503 K2a, I5) a row with no recordedVia written AFTER the tenant's first live-stamped row fires;
 *                                    a stamped row, and an older null row (the self-test row, written before the cut), are clean
 *
 * Runs only under `npm run local:test:db`. Tenants are throwaway `qa-w1505-<run>-<n>` slugs approved by `assertTestTenant`;
 * afterAll deletes what this run made.
 */
import { randomUUID } from "crypto";
import { spawnSync } from "child_process";
import path from "path";
import { Client } from "pg";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "./testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const SCRIPT = path.join(
  path.resolve(__dirname, "../../../.."),
  "scripts",
  "data-integrity-report.mjs",
);
const CHECKS = [
  "invoice-partial-status-drift",
  "payment-group-mixed-tenant",
  "buyer-request-group-overapplied",
  "payment-unrecorded",
] as const;

describeDb("W-1505 PR1: integrity report new checks (real Postgres)", () => {
  let prisma: PrismaService;
  let ctl: Client;
  let url = "";
  const tenantIds: string[] = [];
  let seq = 0;
  let invSeq = 0;

  type T = { id: string; slug: string; customerId: string };
  const fx: Record<string, string> = {};
  let a: T;
  let b: T;
  let c: T;

  beforeAll(async () => {
    url = requireLocalDatabaseUrl();
    prisma = new PrismaService(new TenantContextService());
    await prisma.$connect();
    ctl = new Client({ connectionString: url });
    await ctl.connect();
    a = await seedTenant("a");
    b = await seedTenant("b");
    c = await seedTenant("c");

    // payment-unrecorded (I5): the cut is the first row stamped by a live surface (day 10). A null row before it is the
    // self-test row (clean); a null row after it fires; a stamped row after it is clean.
    const day = (n: number) => new Date(Date.UTC(2026, 0, n));
    const inC = await invoice(c, "SENT", 500);
    fx.unrecOld = (await paymentAt(c, inC.id, day(5), null)).id;
    await paymentAt(c, inC.id, day(10), "STAFF");
    fx.unrecFire = (await paymentAt(c, inC.id, day(11), null)).id;
    fx.unrecStamped = (await paymentAt(c, inC.id, day(12), "COUNTER")).id;

    // invoice-partial-status-drift
    fx.partialFire = (await invoice(a, "PARTIAL", 100)).id;
    const partialClean = await invoice(a, "PARTIAL", 100);
    fx.partialClean = partialClean.id;
    await payment(a, partialClean.id, 40);

    // payment-group-mixed-tenant: one group across A and B fires; a group inside A is clean
    fx.mixedGroup = randomUUID();
    fx.oneTenantGroup = randomUUID();
    await payment(a, (await invoice(a, "SENT", 100)).id, 10, fx.mixedGroup);
    await payment(b, (await invoice(b, "SENT", 100)).id, 10, fx.mixedGroup);
    const inA = await invoice(a, "SENT", 100);
    await payment(a, inA.id, 10, fx.oneTenantGroup);
    await payment(a, inA.id, 10, fx.oneTenantGroup);

    // buyer-request-group-overapplied
    const over = await invoice(a, "SENT", 200);
    fx.overGroup = randomUUID();
    await payment(a, over.id, 60, fx.overGroup);
    fx.overReq = await request(a, "CASH", "APPROVED", 50, fx.overGroup);
    const exact = await invoice(a, "SENT", 200);
    fx.exactGroup = randomUUID();
    await payment(a, exact.id, 60, fx.exactGroup);
    fx.exactReq = await request(a, "CASH", "APPROVED", 60, fx.exactGroup);
    const card = await invoice(a, "SENT", 200);
    fx.cardGroup = randomUUID();
    await payment(a, card.id, 60, fx.cardGroup);
    fx.cardReq = await request(a, "CARD", "SETTLED", 50, fx.cardGroup);
  }, 120_000);

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      await prisma.buyerPaymentRequest.deleteMany(where).catch(swallow);
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await ctl?.end().catch(swallow);
    await prisma?.$disconnect();
  }, 120_000);

  async function seedTenant(label: string): Promise<T> {
    seq += 1;
    const slug = assertTestTenant(
      `qa-w1505-${RUN}-${seq}-${label}`,
      "data-integrity-checks.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `w1505 ${slug}` } });
    tenantIds.push(tenant.id);
    const user = await prisma.user.create({
      data: {
        email: `${slug}@example.invalid`,
        username: slug,
        role: "CUSTOMER",
        tenantId: tenant.id,
      },
    });
    const customer = await prisma.customer.create({
      data: {
        userId: user.id,
        businessName: `c ${label}`,
        contactName: `c ${label}`,
        tenantId: tenant.id,
      },
    });
    return { id: tenant.id, slug, customerId: customer.id };
  }

  function invoice(t: T, status: string, total: number) {
    invSeq += 1;
    return prisma.invoice.create({
      data: {
        tenantId: t.id,
        customerId: t.customerId,
        invoiceNumber: `INV-W1505-${RUN}-${invSeq}`,
        status,
        subtotal: total,
        total,
      } as any,
    });
  }

  function payment(t: T, invoiceId: string, amount: number, paymentGroupId?: string) {
    return prisma.invoicePayment.create({
      data: {
        tenantId: t.id,
        invoiceId,
        amount,
        method: "CASH",
        status: "PAID",
        paymentGroupId,
      } as any,
    });
  }

  function paymentAt(t: T, invoiceId: string, createdAt: Date, recordedVia: string | null) {
    return prisma.invoicePayment.create({
      data: {
        tenantId: t.id,
        invoiceId,
        amount: 10,
        method: "CASH",
        status: "PAID",
        createdAt,
        recordedVia,
        recordedById: recordedVia ? "u-test" : null,
      } as any,
    });
  }

  async function request(
    t: T,
    kind: string,
    status: string,
    amount: number,
    paymentGroupId: string,
  ) {
    const r = await prisma.buyerPaymentRequest.create({
      data: {
        tenantId: t.id,
        customerId: t.customerId,
        kind,
        status,
        amount,
        paymentGroupId,
      } as any,
    });
    return r.id;
  }

  function runReport(slug: string): Record<string, string[]> {
    const res = spawnSync("node", [SCRIPT, "--tenant", slug, "--verbose"], {
      env: { ...process.env, DATABASE_URL: url },
      encoding: "utf8",
      timeout: 120_000,
    });
    expect(res.status).not.toBe(2); // 2 = a check errored or the run failed
    const ids: Record<string, string[]> = {};
    const verbose = res.stdout.split("--- VERBOSE")[1] ?? "";
    for (const block of verbose.split(/\n(?=\[(?:critical|high|medium|low)\] )/)) {
      const head = /^\[\w+\] (\S+) \(\d+ rows\):/.exec(block.trim());
      if (head) {
        ids[head[1]] = block
          .split("\n")
          .slice(1)
          .map((l) => l.trim().split(/\s+/)[0])
          .filter((id) => /^[0-9a-f-]{36}$/.test(id));
      }
    }
    return ids;
  }

  it("invoice-partial-status-drift: fires on a PARTIAL invoice with no payment, clean with a part payment", () => {
    const ids = runReport(a.slug)[CHECKS[0]] ?? [];
    expect(ids).toContain(fx.partialFire);
    expect(ids).not.toContain(fx.partialClean);
  }, 150_000);

  it("payment-group-mixed-tenant: fires for a group across two tenants (both runs), clean for a one-tenant group", () => {
    const ra = runReport(a.slug)[CHECKS[1]] ?? [];
    expect(ra).toContain(fx.mixedGroup);
    expect(ra).not.toContain(fx.oneTenantGroup);
    expect(runReport(b.slug)[CHECKS[1]] ?? []).toContain(fx.mixedGroup);
  }, 150_000);

  it("buyer-request-group-overapplied: fires on an over-applied APPROVED cash request, clean when exact or a SETTLED card request", () => {
    const ids = runReport(a.slug)[CHECKS[2]] ?? [];
    expect(ids).toContain(fx.overReq);
    expect(ids).not.toContain(fx.exactReq);
    expect(ids).not.toContain(fx.cardReq);
  }, 150_000);

  it("payment-unrecorded fires on a null-recorder row written after a stamped row, clean on a stamped row and on an older null row (the self-test row)", () => {
    const ids = runReport(c.slug)[CHECKS[3]] ?? [];
    expect(ids).toContain(fx.unrecFire);
    expect(ids).not.toContain(fx.unrecStamped);
    expect(ids).not.toContain(fx.unrecOld);
    // tenant isolation: another tenant's unstamped rows never enter this run, and this tenant's cut never reaches tenant A
    expect(runReport(a.slug)[CHECKS[3]] ?? []).not.toContain(fx.unrecFire);
  }, 150_000);
});
