/**
 * W-1963 C4: reopening a CANCELLED order (`order.reopen`) and "Deliver again" on a REFUSED one (`order.deliverAgain`) revive the
 * order's full value, so each is a take site judged by the credit limit. Real Postgres, the real OrdersService. Limit 100.00,
 * the order is 500.00.
 */
jest.mock("../invoices/invoices.service", () => ({
  InvoicesService: jest.fn().mockImplementation(() => ({})),
}));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { buildDbOrdersService } from "../common/testing/orders-service-db-harness";
import { PolicyService } from "../policy/policy.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

/**
 * W-1963 C4: one throwaway `qa-w1963c4-<tag>-<run>` tenant, a real OrdersService on real Postgres and the credit mode stored
 * the way orders.credit-race.db.spec.ts stores it (`block` is not writable through the API yet). The caller jest.mock()s
 * InvoicesService and NotificationsService first, as every harness user does. Test data only.
 */
async function creditBlockFixture(tag: string, specName: string) {
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-w1963c4-${tag}-${run}`, specName);
  const pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
  const raw = new PrismaClient({ adapter: new PrismaPg(pool) });
  const tenantCtx = new TenantContextService();
  const prisma = new PrismaService(tenantCtx);
  await prisma.$connect();
  const policies = new PolicyService(prisma);
  const tenantId = (await raw.tenant.create({ data: { slug, name: `C4 ${slug}` } })).id;
  const op = await raw.user.create({
    data: { email: `op-${run}@example.test`, username: `op-${run}`, role: "OPERATOR", tenantId },
  });
  const staff = {
    sub: op.id,
    username: op.username,
    role: "OPERATOR",
    status: "ACTIVE",
    forcePasswordChange: false,
    tenantId,
    tenantSlug: slug,
  } as JwtPayload;
  const orders = Object.assign(buildDbOrdersService(prisma, tenantCtx), {
    policies,
    oversellReader: { read: async () => false },
  });
  const inTenant = <T>(fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);
  /** `null` stores nothing (an unset business). */
  async function setMode(value: "block" | "watch" | null) {
    await raw.policyValue.deleteMany({ where: { tenantId, key: "credit.limitMode" } });
    if (value)
      await raw.policyValue.create({
        data: { tenantId, key: "credit.limitMode", scopeType: "TENANT", value, reason: specName },
      });
    policies.invalidate(tenantId);
  }
  /** A customer with a credit limit of `limit` and one order of `total` in `status` (the judge reads the order's total, not lines). */
  async function orderOf(tag2: string, status: string, total: number, limit = 100) {
    const u = await raw.user.create({
      data: {
        email: `${tag2}-${run}@example.test`,
        username: `${tag2}-${run}`,
        role: "CUSTOMER",
        tenantId,
      },
    });
    const c = await raw.customer.create({
      data: {
        userId: u.id,
        businessName: `${tag2} co`,
        contactName: "C4",
        tenantId,
        creditLimit: limit.toFixed(2),
      },
    });
    const o = await raw.order.create({
      data: {
        customerId: c.id,
        status: status as never,
        subtotal: total.toFixed(2),
        total: total.toFixed(2),
        tenantId,
      },
    });
    return { customerId: c.id, orderId: o.id };
  }
  const statusOf = async (id: string) =>
    (await raw.order.findUniqueOrThrow({ where: { id } })).status;
  const outcome = async (p: Promise<unknown>) => {
    try {
      return { ok: true as const, value: (await p) as any };
    } catch (e: any) {
      if (typeof e?.getStatus !== "function") throw e;
      return { ok: false as const, status: e.getStatus() as number, body: e.getResponse() as any };
    }
  };
  async function cleanup() {
    const w = { where: { tenantId } };
    const swallow = () => undefined;
    await raw.auditLog.deleteMany(w).catch(swallow);
    await raw.orderRevision.deleteMany(w).catch(swallow);
    await raw.stockMovement.deleteMany(w).catch(swallow);
    await raw.order.deleteMany(w).catch(swallow);
    await raw.customer.deleteMany(w).catch(swallow);
    await raw.policyValue.deleteMany(w).catch(swallow);
    await raw.user.deleteMany(w).catch(swallow);
    await raw.tenant.deleteMany({ where: { id: tenantId } }).catch(swallow);
    await prisma.$disconnect();
    await raw.$disconnect();
    await pool.end();
  }
  return { raw, orders, staff, inTenant, setMode, orderOf, statusOf, outcome, cleanup };
}

describeDb("W-1963 C4: reopen is judged by the credit limit, real Postgres", () => {
  let f: Awaited<ReturnType<typeof creditBlockFixture>>;
  const reopen = (id: string) =>
    f.inTenant(() => f.orders.reopenOrder(id, f.staff)) as Promise<{ status: string }>;

  beforeAll(async () => {
    f = await creditBlockFixture("reopen", "orders.reopen-credit.db.spec.ts");
  }, 120_000);
  afterAll(() => f?.cleanup(), 120_000);

  it("block: reopen a cancelled 500.00 order, limit 100.00", async () => {
    await f.setMode("block");
    const { orderId } = await f.orderOf("rb", "CANCELLED", 500);
    const r = await f.outcome(reopen(orderId));
    expect(r).toMatchObject({
      ok: false,
      status: 409,
      body: { code: "CREDIT_LIMIT_EXCEEDED", limit: 100 },
    });
    expect(await f.statusOf(orderId)).toBe("CANCELLED"); // nothing was reopened
  });

  it("block: a reopen inside the limit goes through", async () => {
    await f.setMode("block");
    const { orderId } = await f.orderOf("rin", "CANCELLED", 50);
    expect((await reopen(orderId)).status).toBe("PENDING");
  });

  it("watch: the over-limit reopen is saved and one watch row is written", async () => {
    await f.setMode("watch");
    const { orderId } = await f.orderOf("rw", "CANCELLED", 500);
    expect((await reopen(orderId)).status).toBe("PENDING");
    const rows = await f.raw.auditLog.findMany({
      where: { action: "credit-limit.watch", entityType: "Order", entityId: orderId },
    });
    expect(rows).toHaveLength(1);
  });

  it("unset: the over-limit reopen is not judged, exactly as today", async () => {
    await f.setMode(null);
    const { orderId } = await f.orderOf("ru", "CANCELLED", 500);
    expect((await reopen(orderId)).status).toBe("PENDING");
  });
});

describeDb("W-1963 C4: Deliver again is judged by the credit limit, real Postgres", () => {
  let f: Awaited<ReturnType<typeof creditBlockFixture>>;
  const again = (id: string) =>
    f.inTenant(() => f.orders.changeStatus(id, { status: "CONFIRMED" }, f.staff)) as Promise<{
      status: string;
    }>;

  beforeAll(async () => {
    f = await creditBlockFixture("again", "orders.reopen-credit.db.spec.ts");
  }, 120_000);
  afterAll(() => f?.cleanup(), 120_000);

  it("block: Deliver again, 500.00, limit 100.00", async () => {
    await f.setMode("block");
    const { orderId } = await f.orderOf("ab", "REFUSED", 500);
    const r = await f.outcome(again(orderId));
    expect(r).toMatchObject({
      ok: false,
      status: 409,
      body: { code: "CREDIT_LIMIT_EXCEEDED", limit: 100 },
    });
    expect(await f.statusOf(orderId)).toBe("REFUSED");
  });

  it("block: Deliver again inside the limit goes through", async () => {
    await f.setMode("block");
    const { orderId } = await f.orderOf("ain", "REFUSED", 50);
    expect((await again(orderId)).status).toBe("CONFIRMED");
  });

  it("unset: the over-limit Deliver again is not judged, exactly as today", async () => {
    await f.setMode(null);
    const { orderId } = await f.orderOf("au", "REFUSED", 500);
    expect((await again(orderId)).status).toBe("CONFIRMED");
  });
});
