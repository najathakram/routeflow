/**
 * W-2762: on POST /buyer/orders the SAME Idempotency-Key never doubles an order and says `replayed: true`;
 * a NEW key is a new buy and adds. Real BuyerController.createOrder and OrdersService on real Postgres,
 * on both paths (folded into the open order, and a new order).
 * SAFETY: one throwaway qa-w2762-<run> tenant; afterAll deletes exactly this run's rows.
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
import { Logger } from "@nestjs/common";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { _resetLockPoolForTests } from "../common/db-locks";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { EncryptionService } from "../common/encryption.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { BuyerController } from "./buyer.controller";
import { OrdersService } from "../orders/orders.service";
import { INVOICE_EDIT_STUBS } from "../orders/testing/invoice-edit-stubs";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const UNIT_PRICE = 10;

describeDb("W-2762 — the same key never doubles; a new key adds (real Postgres)", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let orders: any;
  let controller: any;
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-w2762-${run}`, "buyer-order-same-key.db.spec.ts");
  let tenantId = "";
  let buyerUserId = "";
  let customerId = "";
  let productId = "";

  const ctx = () => ({
    customerId,
    tenantId,
    tenantSlug: slug,
    userId: buyerUserId,
    customer: { id: customerId, businessName: `Acme ${run}` },
  });
  const submit = (items: any[], extra: Record<string, unknown> = {}, key?: string) =>
    tenantCtx.run(tenantId, () => controller.createOrder({ items, ...extra }, ctx(), key));
  const orderCount = () => raw.order.count({ where: { tenantId } });
  const snapshot = async (orderId: string) => {
    const o = await raw.order.findUniqueOrThrow({
      where: { id: orderId },
      include: { lineItems: { orderBy: { position: "asc" } } },
    });
    return {
      orderNumber: o.orderNumber,
      status: o.status,
      subtotal: Number(o.subtotal),
      total: Number(o.total),
      lines: o.lineItems.map((l) => ({
        productId: l.productId,
        qty: Number(l.qty),
        unitPrice: Number(l.unitPrice),
        subtotal: Number(l.subtotal),
      })),
    };
  };

  async function wipe() {
    const ids = (await raw.order.findMany({ where: { tenantId }, select: { id: true } })).map(
      (o) => o.id,
    );
    await (raw as any).orderRevision?.deleteMany?.({ where: { orderId: { in: ids } } });
    await raw.stockMovement.deleteMany({ where: { productId } });
    await raw.orderItem.deleteMany({ where: { tenantId } });
    await raw.order.deleteMany({ where: { tenantId } });
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    raw = new PrismaClient({ adapter: new PrismaPg(pool) });
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const systemConfig = new SystemConfigService(
      prisma,
      new EncryptionService({ get: () => undefined } as any),
    );
    orders = Object.assign(Object.create(OrdersService.prototype), {
      prisma,
      gateway: {
        emitOrderCreated: jest.fn(),
        emitUrgentOrder: jest.fn(),
        emitOrderStatusChanged: jest.fn(),
        emitLowStock: jest.fn(),
      },
      notifications: {
        sendToCustomer: jest.fn().mockResolvedValue(undefined),
        sendToUser: jest.fn().mockResolvedValue(1),
      },
      messaging: { notifyEvent: jest.fn().mockResolvedValue(undefined) },
      systemConfig,
      featureConfig: { getEffectiveMode: async () => "on" },
      entitlements: { hasFlag: async () => true },
      sellingRestrictions: {
        getPolicy: async () => ({ enabled: false, addressPrecedence: "BILLING_FIRST" }),
        assertLinesSellable: async () => undefined,
      },
      authGuard: { assertAuthorizedOrThrow: async () => undefined },
      promotionsService: { activeForCatalog: async () => [] },
      tenantCtx,
      invoicesService: {
        findOpenOrderDraft: async () => null,
        revertLinkedInvoicesForOrderEdit: async () => undefined,
        resyncOrderInvoicesForEdit: async () => [],
        ...INVOICE_EDIT_STUBS,
        reconcileOrderDraftInvoice: async () => undefined,
      },
      creditNotes: {
        validateSelectionsForCustomer: async () => undefined,
        settleOrderCreditsInTx: async () => ({ applied: 0, unapplied: 0 }),
      },
      logger: new Logger(OrdersService.name),
      inlineReturns: {},
      oversellReader: { read: async () => ({ allowOversell: true }) },
    });
    controller = Object.assign(Object.create(BuyerController.prototype), {
      prisma,
      ordersService: orders,
      logger: new Logger("BuyerController"),
    });

    tenantId = (await raw.tenant.create({ data: { slug, name: `W-2762 ${slug}` } })).id;
    buyerUserId = (
      await raw.user.create({
        data: {
          email: `b-${run}@example.test`,
          username: `b-${run}`,
          role: "CUSTOMER",
          tenantId,
        },
      })
    ).id;
    customerId = (
      await raw.customer.create({
        data: { userId: buyerUserId, businessName: `Acme ${run}`, contactName: "T", tenantId },
      })
    ).id;
    productId = (
      await raw.product.create({
        data: {
          name: `Bread ${run}`,
          unit: "Each",
          pricePerUnit: String(UNIT_PRICE),
          currentStock: "100000",
          tenantId,
        },
      })
    ).id;
  }, 120_000);

  beforeEach(async () => {
    await wipe();
  });

  afterAll(async () => {
    try {
      await wipe();
      await raw.auditLog.deleteMany({ where: { tenantId } });
      await raw.product.deleteMany({ where: { tenantId } });
      await raw.customer.deleteMany({ where: { tenantId } });
      await raw.user.deleteMany({ where: { tenantId } });
      await raw.tenant.deleteMany({ where: { id: tenantId } });
    } finally {
      await _resetLockPoolForTests();
      await prisma?.$disconnect();
      await raw?.$disconnect();
      await pool?.end();
    }
  }, 120_000);

  const orders_ = async () => {
    const rows = await raw.order.findMany({ where: { tenantId }, select: { id: true } });
    return Promise.all(rows.map((r) => snapshot(r.id)));
  };
  const cart = () => [{ productId, qty: 3 }];
  const units = async () => (await orders_()).map((o) => o.lines.map((l) => l.qty));
  const totals = async () => (await orders_()).map((o) => o.total);

  it("same key, first order still open: one order, unchanged, answered replayed (folding path)", async () => {
    const first = await submit(cart(), {}, `k-${run}-1`);
    const again = await submit(cart(), {}, `k-${run}-1`);
    const noted = await submit(cart(), { notes: "Back door" }, `k-${run}-1`);
    expect(again.id).toBe(first.id);
    expect(again.replayed).toBe(true);
    expect(noted.replayed).toBe(true);
    expect(await units()).toEqual([[3]]);
    expect(await totals()).toEqual([3 * UNIT_PRICE]);
  }, 120_000);

  it("same key on the new-order path: one order, answered replayed", async () => {
    const first = await submit(cart(), { forceNew: true }, `k-${run}-2`);
    const again = await submit(cart(), { forceNew: true }, `k-${run}-2`);
    expect(again.id).toBe(first.id);
    expect(again.replayed).toBe(true);
    expect(await orderCount()).toBe(1);
    expect(await totals()).toEqual([3 * UNIT_PRICE]);
  }, 120_000);

  it("same key with an edited cart is refused and writes nothing", async () => {
    await submit(cart(), {}, `k-${run}-3`);
    const err: any = await submit([{ productId, qty: 4 }], {}, `k-${run}-3`).catch((e) => e);
    expect(err?.status).toBe(409);
    expect(err?.response?.code).toBe("IDEMPOTENCY_KEY_CART_MISMATCH");
    expect(await totals()).toEqual([3 * UNIT_PRICE]);
  }, 120_000);

  it("a new key adds to the open order, and a normal answer carries no replayed", async () => {
    const first = await submit(cart(), {}, `k-${run}-4`);
    const added = await submit(cart(), {}, `k-${run}-5`);
    expect(first).not.toHaveProperty("replayed");
    expect(added).not.toHaveProperty("replayed");
    expect(added.id).toBe(first.id);
    expect(await units()).toEqual([[6]]);
    expect(await totals()).toEqual([2 * 3 * UNIT_PRICE]);
  }, 120_000);

  it("new keys on the new-order path make two orders, neither replayed", async () => {
    const first = await submit(cart(), { forceNew: true }, `k-${run}-6`);
    const second = await submit(cart(), { forceNew: true }, `k-${run}-7`);
    expect(first).not.toHaveProperty("replayed");
    expect(second).not.toHaveProperty("replayed");
    expect(await totals()).toEqual([3 * UNIT_PRICE, 3 * UNIT_PRICE]);
  }, 120_000);

  // Guards (the server is unchanged here): the refusals the cart page answers, on real rows.
  const refusal = (p: Promise<any>) => p.then(() => null).catch((e) => e?.response);

  it("an open order of 2, press 3 (folded to 5), cart changed to 4: refused, still 5 at $50.00", async () => {
    await submit([{ productId, qty: 2 }], {}, `k-${run}-10`);
    await submit(cart(), {}, `k-${run}-11`);
    const res = await refusal(submit([{ productId, qty: 4 }], {}, `k-${run}-11`));
    expect(res).toMatchObject({ code: "IDEMPOTENCY_KEY_CONFLICT", reason: "CART_MISMATCH" });
    expect(res.orderId).toBeTruthy();
    expect(await units()).toEqual([[5]]);
    expect(await totals()).toEqual([50]);
  }, 120_000);

  it("ordering the changed cart too (forceNew, new key) makes $30.00 and $40.00, once, never folded", async () => {
    await submit(cart(), {}, `k-${run}-12`);
    await refusal(submit([{ productId, qty: 4 }], {}, `k-${run}-12`));
    const too = () => submit([{ productId, qty: 4 }], { forceNew: true }, `k-${run}-13`);
    await too();
    expect((await too()).replayed).toBe(true); // its own answer lost: no third order
    await submit([{ productId, qty: 1 }], {}, `k-${run}-14`); // a later cart folds into the FIRST only
    expect((await totals()).sort()).toEqual([40, 40]);
    expect(await orderCount()).toBe(2);
  }, 120_000);

  it("a cancelled first order refuses the same cart, and a new key orders it again", async () => {
    const first = await submit(cart(), {}, `k-${run}-15`);
    await raw.order.update({ where: { id: first.id }, data: { status: "CANCELLED" } });
    await raw.orderItem.updateMany({ where: { orderId: first.id }, data: { status: "CANCELLED" } });
    const res = await refusal(submit(cart(), {}, `k-${run}-15`));
    expect(res?.code).toBe("IDEMPOTENCY_KEY_CART_MISMATCH");
    const again = await submit(cart(), { forceNew: true }, `k-${run}-16`);
    expect(again.id).not.toBe(first.id);
    expect(await orderCount()).toBe(2);
  }, 120_000);

  it("a first press FOLDED into an order that was then cancelled is refused too", async () => {
    const first = await submit([{ productId, qty: 2 }], {}, `k-${run}-17`);
    await submit(cart(), {}, `k-${run}-18`);
    await raw.order.update({ where: { id: first.id }, data: { status: "CANCELLED" } });
    await raw.orderItem.updateMany({ where: { orderId: first.id }, data: { status: "CANCELLED" } });
    const res = await refusal(submit(cart(), {}, `k-${run}-18`));
    expect(res).toMatchObject({ code: "IDEMPOTENCY_KEY_CART_MISMATCH", orderId: first.id });
    expect(await orderCount()).toBe(1);
  }, 120_000);

  it("A holds 2, add 3, A cancelled, B open with 1: the repeat answers replayed CANCELLED, B unchanged", async () => {
    const a = await submit([{ productId, qty: 2 }], {}, `k-${run}-19`);
    await submit(cart(), {}, `k-${run}-20`);
    await raw.order.update({ where: { id: a.id }, data: { status: "CANCELLED" } });
    await raw.orderItem.updateMany({ where: { orderId: a.id }, data: { status: "CANCELLED" } });
    const b = await submit([{ productId, qty: 1 }], {}, `k-${run}-21`);
    const again = await submit(cart(), {}, `k-${run}-20`);
    expect(again).toMatchObject({ id: a.id, replayed: true, status: "CANCELLED" });
    expect(await snapshot(b.id)).toMatchObject({ total: 10 });
    expect(await orderCount()).toBe(2);
  }, 120_000);
});
