/**
 * W-2776: a box added on Edit order (tap, shared code, search) or at the stop keeps its box count.
 * Real Postgres, a REAL OrdersService (the change-request-door.b1659 harness).
 * SAFETY: one throwaway `qa-w2776-<run>` tenant approved by `assertTestTenant`; `afterAll` deletes its rows. Dummy data only.
 */
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { Logger } from "@nestjs/common";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { EncryptionService } from "../common/encryption.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { OrdersService } from "./orders.service";
import { PolicyService } from "../policy/policy.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { InvoicesService } from "../invoices/invoices.service";

import { standardRestockResolver } from "../returns/returns-restock-pieces";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const UPB = 10;
const PRICE = 24;

describeDb("W-2776: an added box keeps its box count", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let orders: any;
  let promos: any[] = [];
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-w2776-${run}`, "added-line-split.db.spec.ts");
  let tenantId = "";
  let customerId = "";
  let driverUserId = "";
  let driverId = "";
  let operatorUserId = "";
  let buyerUserId = "";
  let n = 0;

  const as = (role: string, sub: string): JwtPayload =>
    ({
      sub,
      username: `u-${run}`,
      role,
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    }) as JwtPayload;
  const operator = () => as("OPERATOR", operatorUserId);
  const driver = () => as("DRIVER", driverUserId);

  async function product(extra: Record<string, unknown> = {}) {
    n += 1;
    return raw.product.create({
      data: {
        tenantId,
        name: `Acme Pod ${run}-${n}`,
        unit: "Box",
        pricePerUnit: PRICE,
        unitsPerBox: UPB,
        currentStock: 1000,
        ...extra,
      } as any,
    });
  }
  async function order(status = "PENDING") {
    n += 1;
    return raw.order.create({
      data: {
        tenantId,
        customerId,
        status,
        orderNumber: `ORD-W2776-${run}-${n}`,
        subtotal: 0,
        tax: 0,
        total: 0,
      } as any,
    });
  }
  const add = (orderId: string, item: Record<string, unknown>, user = operator()) =>
    tenantCtx.run(tenantId, () =>
      orders.updateOrderItems(orderId, { replaceAll: false, items: [item] }, user),
    );
  const stock = async (id: string) =>
    Number((await raw.product.findUniqueOrThrow({ where: { id } })).currentStock);

  /** What the line, the order and the stock hold: the money proof's columns. */
  async function read(orderId: string, productId: string) {
    const l: any = await raw.orderItem.findFirstOrThrow({ where: { orderId, productId } });
    const o: any = await raw.order.findUniqueOrThrow({ where: { id: orderId } });
    const row = {
      qty: Number(l.qty),
      boxes: l.boxes,
      pieces: l.pieces,
      pack: l.unitsPerBox == null ? null : Number(l.unitsPerBox),
      price: Number(l.unitPrice),
      free: l.promoFreeUnits == null ? 0 : Number(l.promoFreeUnits),
      subtotal: Number(l.subtotal),
      categoryTax: Number(l.categoryTaxAmount ?? 0),
      total: Number(o.total),
      stockOut: 1000 - (await stock(productId)),
      lineOut: Number(l.outPieces), // W-3345: the line's own stock, and the pack it left in
      packAtSale: l.packAtSale,
    };
    process.stdout.write(`W2776 ${expect.getState().currentTestName}: ${JSON.stringify(row)}\n`);
    return row;
  }

  /** An OUT_FOR_DELIVERY order on an IN_PROGRESS run with a pending ADD_ITEM of `qty` bare. */
  async function atStop(productId: string, qty: number) {
    const o = await order("OUT_FOR_DELIVERY");
    const route = await raw.route.create({ data: { name: `r-${run}-${n}`, tenantId } as any });
    const routeStop = await raw.routeStop.create({
      data: { tenantId, routeId: route.id, stopNumber: 1, customerId } as any,
    });
    const rr = await raw.routeRun.create({
      data: {
        tenantId,
        routeId: route.id,
        scheduledDate: new Date("2026-12-04T00:00:00.000Z"),
        status: "IN_PROGRESS" as any,
        driverId,
      },
    });
    const stop = await raw.routeRunStop.create({
      data: {
        tenantId,
        routeRunId: rr.id,
        routeStopId: routeStop.id,
        stopNumber: 1,
        status: "PENDING" as any,
      } as any,
    });
    await raw.order.update({
      where: { id: o.id },
      data: { routeRunId: rr.id, routeRunStopId: stop.id },
    });
    const cr = await raw.changeRequest.create({
      data: {
        tenantId,
        orderId: o.id,
        productId,
        routeRunStopId: stop.id,
        type: "ADD_ITEM" as any,
        requestedByRole: "DRIVER",
        payload: { productId, qty, boxes: null, pieces: null, productName: "Add-on" },
      } as any,
    });
    await tenantCtx.run(tenantId, () => orders.approveChangeRequestAtStop(cr.id, driver()));
    return o.id;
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
    const anyMethod = new Proxy(
      {},
      { get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : jest.fn()) },
    );
    const invoices: any = Object.assign(Object.create(InvoicesService.prototype), {
      prisma,
      creditNotes: { settleOrderCreditsInTx: async () => ({ applied: 0, unapplied: 0 }) },
      authority: { can: async () => false },
      ledger: anyMethod,
      gateway: anyMethod,
      commissionEngine: { syncInvoiceCommissionSafe: async () => undefined },
      logger: new Logger("w2776-invoices"),
    });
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
      entitlements: { hasFlag: async () => true },
      sellingRestrictions: {
        getPolicy: async () => ({ enabled: false, addressPrecedence: "BILLING_FIRST" }),
        assertLinesSellable: async () => undefined,
      },
      authGuard: { assertAuthorizedOrThrow: async () => undefined },
      tenantCtx,
      invoicesService: invoices,
      creditNotes: {
        settleOrderCreditsInTx: async () => ({ applied: 0, unapplied: 0 }),
        previewOrderCreditRelease: async () => [],
        releaseOrderCreditsInTx: async () => undefined,
      },
      logger: new Logger(OrdersService.name),
      inlineReturns: {},
      oversellReader: { read: async () => false },
      policies: new PolicyService(prisma),
      promotionsService: { activeForCatalog: async () => promos },
      mergeAllPendingForCustomer: async () => null,
    });
    tenantId = (await raw.tenant.create({ data: { slug, name: `W2776 ${slug}` } })).id;
    const user = async (tag: string, role: string) =>
      (
        await raw.user.create({
          data: {
            email: `${tag}-${run}@example.test`,
            username: `${tag}-${run}`,
            role: role as any,
            tenantId,
          },
        })
      ).id;
    buyerUserId = await user("b", "CUSTOMER");
    operatorUserId = await user("o", "OPERATOR");
    driverUserId = await user("d", "DRIVER");
    driverId = (await raw.driver.create({ data: { userId: driverUserId, tenantId } as any })).id;
    customerId = (
      await raw.customer.create({
        data: { userId: buyerUserId, businessName: "Acme Test", contactName: "Tester", tenantId },
      })
    ).id;
  }, 120_000);

  afterAll(async () => {
    const where = { tenantId };
    await raw.auditLog.deleteMany({ where });
    await raw.changeRequest.deleteMany({ where });
    await raw.invoiceItem.deleteMany({ where });
    await raw.invoice.deleteMany({ where });
    await raw.deliveryMutation.deleteMany({ where: { order: where } });
    await raw.orderRevision.deleteMany({ where: { order: where } });
    await raw.stockMovement.deleteMany({ where });
    await raw.orderItem.deleteMany({ where });
    await raw.order.deleteMany({ where });
    await raw.routeRunStop.deleteMany({ where });
    await raw.routeRun.deleteMany({ where });
    await raw.routeStop.deleteMany({ where });
    await raw.route.deleteMany({ where });
    await raw.driver.deleteMany({ where });
    await raw.product.deleteMany({ where });
    await raw.trackedCategory.deleteMany({ where });
    await raw.customer.deleteMany({ where });
    await raw.user.deleteMany({ where });
    await raw.tenant.deleteMany({ where: { id: tenantId } });
    await prisma?.$disconnect();
    await raw?.$disconnect();
    await pool?.end();
  }, 120_000);

  const BOX = {
    qty: UPB,
    boxes: 1,
    pieces: 0,
    pack: UPB,
    price: PRICE,
    subtotal: 24,
    stockOut: 10,
    lineOut: 10,
    packAtSale: UPB,
  };

  it("1 box added: stored 1 box, 0 pieces, 10; same money and stock", async () => {
    const p = await product();
    const o = await order();
    await add(o.id, { productId: p.id, qty: 1 });
    expect(await read(o.id, p.id)).toMatchObject(BOX);
  }, 60_000);

  it("2 boxes added: 2 boxes, 48.00", async () => {
    const p = await product();
    const o = await order();
    await add(o.id, { productId: p.id, qty: 2 });
    expect(await read(o.id, p.id)).toMatchObject({
      qty: 20,
      boxes: 2,
      pieces: 0,
      subtotal: 48,
      stockOut: 20,
    });
  }, 60_000);

  it("return of the added box: the restock finds its pack", async () => {
    const p = await product();
    const o = await order();
    await add(o.id, { productId: p.id, qty: 1 });
    const answer = await tenantCtx.run(tenantId, () =>
      standardRestockResolver(raw, o.id)({ productId: p.id, qty: 10 } as any),
    );
    expect(answer).toEqual({ pieces: 10 });
  }, 60_000);

  it("pack changed to 12 after the sale, then cancel: 10 pieces go back", async () => {
    const p = await product();
    const o = await order();
    await add(o.id, { productId: p.id, qty: 1 });
    await raw.product.update({ where: { id: p.id }, data: { unitsPerBox: 12 } });
    await tenantCtx.run(tenantId, () =>
      orders.changeStatus(o.id, { status: "CANCELLED" }, operator()),
    );
    expect(await stock(p.id)).toBe(1000);
  }, 60_000);

  it("a product taxed per piece: same category tax and price", async () => {
    const cat = await raw.trackedCategory.create({
      data: { tenantId, name: `Excise ${run}`, taxType: "EXCISE_PER_UNIT", rate: 0.05 } as any,
    });
    const p = await product({ trackedCategoryId: cat.id });
    const o = await order();
    await add(o.id, { productId: p.id, qty: 1 });
    expect(await read(o.id, p.id)).toMatchObject({ ...BOX, categoryTax: 0.5, total: 24.5 });
  }, 60_000);

  it("a promotion counting boxes (stop approval, buy 2 get 1): same free boxes and price", async () => {
    const p = await product();
    promos = [{ id: "promo", type: "BUY_N_GET_M", value: 1, minQty: 2, scope: "ALL" }];
    let orderId: string;
    try {
      orderId = await atStop(p.id, 3);
    } finally {
      promos = [];
    }
    expect(await read(orderId, p.id)).toMatchObject({
      qty: 30,
      boxes: 3,
      pieces: 0,
      free: 1,
      subtotal: 48,
      stockOut: 30,
    });
  }, 60_000);

  it("added at the stop approval: the same split", async () => {
    const p = await product();
    const orderId = await atStop(p.id, 1);
    expect(await read(orderId, p.id)).toMatchObject(BOX);
  }, 60_000);

  it.each([
    ["a pack of 1", { unitsPerBox: 1 }, 2],
    ["no pack", { unitsPerBox: null }, 2],
    ["1.25 boxes (12.5 pieces)", {}, 1.25],
  ])(
    "%s: stored as today",
    async (_name, extra, qty) => {
      const p = await product(extra);
      const o = await order();
      await add(o.id, { productId: p.id, qty });
      expect(await read(o.id, p.id)).toMatchObject({ qty, boxes: null, pieces: null, pack: null });
    },
    60_000,
  );
});
