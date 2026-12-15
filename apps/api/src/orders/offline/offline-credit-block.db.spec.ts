/**
 * W-2152 (parent W-1963 C3): an offline create whose credit check passes before the transaction but is refused under the
 * customer-credit lock is saved as a DRAFT with an open CREDIT_BLOCKED flag, never a 409. An online create keeps the 409.
 * The pass-then-refuse is forced: a second order for the customer commits after the pre-transaction gate, before the tx.
 * Collected only by jest.db.config.js; one throwaway `qa-w2152-<run>` tenant, test data only.
 */
jest.mock("../../invoices/invoices.service", () => ({
  InvoicesService: jest.fn().mockImplementation(() => ({})),
}));
jest.mock("../../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "../../common/testing/db-spec";
import { buildDbOrdersService } from "../../common/testing/orders-service-db-harness";
import { PolicyService } from "../../policy/policy.service";
import { PrismaService } from "../../prisma/prisma.service";
import { TenantContextService } from "../../tenant/tenant-context.service";
import type { JwtPayload } from "../../auth/jwt-payload.interface";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

describeDb("W-2152: offline create refused under the credit lock, real Postgres", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let orders: any;
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-w2152-${run}`, "offline-credit-block.db.spec.ts");
  let tenantId = "";
  let userId = "";
  let productId = "";

  const staff = (): JwtPayload =>
    ({
      sub: userId,
      username: `op-${run}`,
      role: "OPERATOR",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    }) as JwtPayload;

  async function customer(tag: string) {
    const u = await raw.user.create({
      data: {
        email: `${tag}-${run}@example.test`,
        username: `${tag}-${run}`,
        role: "CUSTOMER",
        tenantId,
      },
    });
    return (
      await raw.customer.create({
        data: {
          userId: u.id,
          businessName: `${tag} co`,
          contactName: "T",
          tenantId,
          creditLimit: "100.00",
        },
      })
    ).id;
  }
  const dto = (customerId: string) => ({ customerId, items: [{ productId, qty: 6 }] }); // 60.00
  const quote = {
    total: 60,
    lines: [{ index: 0, unitPrice: 10, unitsPerBox: null, unitLabel: null }],
  };
  const attempt = (customerId: string, offline: boolean) =>
    tenantCtx.run(tenantId, async () => {
      try {
        return await orders.create(
          dto(customerId),
          staff(),
          offline
            ? { skipAutoMerge: true, offline: { quote, createdAt: null, openOrderId: null } }
            : { skipAutoMerge: true },
        );
      } catch (e: any) {
        if (typeof e?.getStatus !== "function") throw e;
        return { refused: e.getStatus(), body: e.getResponse() };
      }
    });
  /** Commits one more 60.00 order for the customer after the pre-transaction gate has passed, before the tx opens. */
  const commitRivalBeforeTx = (customerId: string) => {
    const real = orders.stockTx.bind(orders);
    let done = false;
    orders.stockTx = async (label: string, fn: any, opts?: any) => {
      if (label === "orders.create" && !done) {
        done = true;
        await tenantCtx.run(tenantId, () =>
          orders.create(dto(customerId), staff(), { skipAutoMerge: true }),
        );
      }
      return real(label, fn, opts);
    };
  };

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    raw = new PrismaClient({ adapter: new PrismaPg(pool) });
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const policies = new PolicyService(prisma);
    tenantId = (await raw.tenant.create({ data: { slug, name: `W2152 ${slug}` } })).id;
    userId = (
      await raw.user.create({
        data: {
          email: `op-${run}@example.test`,
          username: `op-${run}`,
          role: "OPERATOR",
          tenantId,
        },
      })
    ).id;
    productId = (
      await raw.product.create({
        data: {
          name: `W2152 product ${run}`,
          unit: "each",
          pricePerUnit: "10.00",
          currentStock: 100000,
          tenantId,
        },
      })
    ).id;
    // `block` is not writable through the API by design: stored the way the C3 race spec stores it.
    await raw.policyValue.create({
      data: {
        tenantId,
        key: "credit.limitMode",
        scopeType: "TENANT",
        value: "block",
        reason: "offline-credit-block.db.spec",
      },
    });
    policies.invalidate(tenantId);
    orders = Object.assign(buildDbOrdersService(prisma, tenantCtx, {}), {
      policies,
      oversellReader: { read: async () => false },
    });
  }, 120_000);

  afterEach(() => delete orders.stockTx);

  afterAll(async () => {
    const w = { where: { tenantId } };
    await raw.orderReviewFlag.deleteMany(w).catch(() => undefined);
    await raw.auditLog.deleteMany(w).catch(() => undefined);
    await raw.stockMovement.deleteMany(w).catch(() => undefined);
    await raw.orderItem.deleteMany(w).catch(() => undefined);
    await raw.order.deleteMany(w).catch(() => undefined);
    await raw.product.deleteMany(w).catch(() => undefined);
    await raw.customer.deleteMany(w).catch(() => undefined);
    await raw.policyValue.deleteMany(w).catch(() => undefined);
    await raw.user.deleteMany(w).catch(() => undefined);
    await raw.tenant.deleteMany({ where: { id: tenantId } }).catch(() => undefined);
    await prisma?.$disconnect();
    await raw?.$disconnect();
    await pool?.end();
  }, 120_000);

  it("block: an offline create that passes the first credit check but is refused under the lock is saved as a DRAFT with an open CREDIT_BLOCKED flag", async () => {
    const c = await customer("offline");
    commitRivalBeforeTx(c);
    const made = await attempt(c, true);
    expect(made.refused).toBeUndefined(); // today: 409
    expect(made.status).toBe("DRAFT");
    const flags = await raw.orderReviewFlag.findMany({ where: { orderId: made.id } });
    expect(flags.map((f) => f.kind)).toEqual(["CREDIT_BLOCKED"]);
    expect(flags[0]).toMatchObject({ resolvedAt: null, detail: { limit: 100 } });
    expect(await raw.order.count({ where: { customerId: c } })).toBe(2); // the rival and the draft, no third
    expect(await raw.order.count({ where: { customerId: c, status: { not: "DRAFT" } } })).toBe(1);
  }, 60_000);

  it("block: the same over-limit online create still answers 409", async () => {
    const c = await customer("online");
    commitRivalBeforeTx(c);
    expect(await attempt(c, false)).toMatchObject({
      refused: 409,
      body: { code: "CREDIT_LIMIT_EXCEEDED" },
    });
    expect(await raw.order.count({ where: { customerId: c } })).toBe(1); // the rival only
  }, 60_000);
});
