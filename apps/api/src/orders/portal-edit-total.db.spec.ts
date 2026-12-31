/**
 * W-3129 (money), real Postgres, over HTTP: what the customer's order page asks the real route is what its Save stores.
 * portal-edit-total.bodies.json holds each row's entry and figures; the page's own test (page.edit-total.test.tsx) reads
 * the same file and shows that the page asks with that entry, so page and server can't drift apart. Two more cases of
 * the page are in order-edit-total.db.spec.ts: "deal ended, raised to 6: 275.00" and "two lines of one product, B to 4".
 * SAFETY: one throwaway `qa-w3129-*` tenant (`assertTestTenant` in `buildOrderStockWorld`), wiped in `afterAll`.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { INestApplication, Logger } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { BuyerController } from "../buyer/buyer.controller";
import { BuyerJwtAuthGuard } from "../buyer/guards/buyer-jwt-auth.guard";
import { buildGlobalValidationPipe } from "../common/global-validation-pipe";
import { describeDb } from "../common/testing/db-spec";
import { listenOnLoopback } from "../common/testing/listen-loopback";
import { buildOrderStockWorld } from "../inventory/testing/order-stock-world";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { OrdersService } from "./orders.service";

type Row = {
  what: string;
  product: { unitsPerBox: number | null; price: number; casePrice: number | null };
  buyNGet1: number | null;
  taxRate: string | null;
  line: Record<string, any>;
  qty: number;
  answer: { subtotal: number; tax: number; total: number; line: object };
};
const ROWS: Row[] = JSON.parse(
  readFileSync(join(__dirname, "portal-edit-total.bodies.json"), "utf8"),
);

describeDb("W-3129: the customer's edit, asked and saved through the portal's routes", () => {
  let w: Awaited<ReturnType<typeof buildOrderStockWorld>>;
  let T: { tenantId: string };
  let app: INestApplication;
  let buyerId: string;
  let now: Row;

  beforeAll(async () => {
    Logger.overrideLogger(false);
    w = await buildOrderStockWorld("w3129", "portal-edit-total.db.spec.ts");
    T = { tenantId: w.tenantId };
    const config = {
      get: async (key: string) => (/tax/i.test(key) ? now.taxRate : null),
      getAll: async () => ({}),
    };
    const deal = () => ({
      ...{ id: "d", type: "BUY_N_GET_M", value: 1, minQty: now.buyNGet1 },
      ...{ scope: "ALL", category: null, productIds: [] },
    });
    Object.assign(w.orders, {
      systemConfig: config,
      promotionsService: { activeForCatalog: async () => (now.buyNGet1 ? [deal()] : []) },
      oversellReader: { read: async () => ({ allowOversell: true }) },
    });
    const email = `buyer-${w.slug}@example.invalid`;
    const account = { email, name: "Acme buyer", passwordHash: "-" };
    buyerId = (await w.prisma.buyerAccount.create({ data: account })).id;
    await w.prisma.customerLink.create({
      data: { ...T, buyerAccountId: buyerId, customerId: w.customerId, status: "ACTIVE" },
    });
    const none = () =>
      new Proxy(
        {},
        { get: (_t, p) => (p === "then" || typeof p === "symbol" ? undefined : jest.fn()) },
      );
    // the sign-in alone is stood in for; the seller guard, the tenant and the body's checks are the route's own
    const signedIn = {
      canActivate: (ctx: any) => {
        ctx.switchToHttp().getRequest().user = { sub: buyerId, type: "BUYER" };
        return true;
      },
    };
    const mod = await Test.createTestingModule({
      controllers: [BuyerController],
      providers: [
        { provide: OrdersService, useValue: w.orders },
        { provide: PrismaService, useValue: w.prisma },
        { provide: TenantContextService, useValue: w.orders.tenantCtx },
      ],
    })
      .useMocker(none)
      .overrideGuard(BuyerJwtAuthGuard)
      .useValue(signedIn)
      .compile();
    app = mod.createNestApplication({ logger: false });
    app.useGlobalPipes(buildGlobalValidationPipe());
    await listenOnLoopback(app);
  }, 120_000);
  afterAll(async () => {
    await w?.prisma.customerLink.deleteMany({ where: T });
    if (buyerId) await w?.prisma.buyerAccount.delete({ where: { id: buyerId } });
    await w?.prisma.productUnit.deleteMany({ where: T });
    await w?.prisma.orderItem.deleteMany({ where: T });
    await w?.prisma.orderRevision.deleteMany({ where: T });
    await w?.cleanup();
    await app?.close();
  }, 120_000);

  const seed = async (row: Row) => {
    const { product, line } = row;
    const productId = await w.product(`p${ROWS.indexOf(row)}`, 100_000); // the name is unique in a business
    await w.prisma.product.update({
      where: { id: productId },
      data: { pricePerUnit: product.price, unitsPerBox: product.unitsPerBox },
    });
    if (product.casePrice != null)
      await w.prisma.productUnit.create({
        data: { ...T, productId, label: "Case", factorToBase: 12, price: product.casePrice },
      });
    const order = await w.prisma.order.create({
      data: {
        ...{ ...T, customerId: w.customerId, orderNumber: `ORD-${productId.slice(0, 8)}` },
        ...{ status: "PENDING", subtotal: line.subtotal, total: line.subtotal },
      } as any,
    });
    const priceType = line.promoFreeUnits ? "PROMO" : "STANDARD";
    const [{ id }] = await w.prisma.orderItem.createManyAndReturn({
      data: [{ ...T, orderId: order.id, productId, position: 0, priceType, ...line } as any],
    });
    return { productId, orderId: order.id, orderItemId: id };
  };
  const stored = async (orderId: string) => {
    const o = await w.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    const lines = await w.prisma.orderItem.findMany({
      where: { orderId, status: { not: "CANCELLED" } },
    });
    return {
      ...{ subtotal: Number(o.subtotal), tax: Number(o.tax), total: Number(o.total) },
      lines: lines.map((l) => ({
        ...{ productId: l.productId, qty: Number(l.qty) },
        ...{ freeUnits: l.promoFreeUnits ?? 0, subtotal: Number(l.subtotal) },
      })),
    };
  };

  it.each(ROWS)("$what: the answer, then the same stored", async (row) => {
    now = row;
    const { productId, orderId, orderItemId } = await seed(row);
    const before = await stored(orderId);
    const body = { items: [{ productId, qty: row.qty, orderItemId }], namesLines: true };
    const url = `/buyer/orders/${orderId}/items`;
    const http = request(app.getHttpServer());

    const asked = await http.post(`${url}/total`).set("X-Tenant-Slug", w.slug).send(body);
    expect([asked.status, asked.body.code]).toEqual([200, undefined]);
    const { line, ...head } = row.answer;
    const want = { ...head, lines: [{ productId, ...line }] };
    expect(asked.body).toMatchObject(want);
    expect(await stored(orderId)).toEqual(before);

    const saved = await http.patch(url).set("X-Tenant-Slug", w.slug).send(body);
    expect([saved.status, saved.body.code]).toEqual([200, undefined]);
    expect(await stored(orderId)).toEqual(want);
  });

  it("a stored fee of 7.50 is in the customer's order and in the answer, and in the saved total", async () => {
    now = { ...ROWS[0] };
    const { productId, orderId, orderItemId } = await seed(now);
    const fee = { shippingFee: 7.5, total: 61.5 }; // on 54.00 of goods
    await w.prisma.order.update({ where: { id: orderId }, data: fee });
    const http = request(app.getHttpServer());
    const url = `/buyer/orders/${orderId}`;
    const read = await http.get(url).set("X-Tenant-Slug", w.slug);
    expect(read.status).toBe(200);
    expect([Number(read.body.shippingFee), Number(read.body.total)]).toEqual([7.5, 61.5]);

    const body = { items: [{ productId, qty: 48, orderItemId }], namesLines: true };
    const asked = await http.post(`${url}/items/total`).set("X-Tenant-Slug", w.slug).send(body);
    expect(asked.body).toMatchObject({ subtotal: 72, tax: 0, shippingFee: 7.5, total: 79.5 });
    const saved = await http.patch(`${url}/items`).set("X-Tenant-Slug", w.slug).send(body);
    expect(saved.status).toBe(200);
    expect(await stored(orderId)).toMatchObject({ subtotal: 72, total: 79.5 });
  });
});
