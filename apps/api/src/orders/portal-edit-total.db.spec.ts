/**
 * W-3129 (money), real Postgres, over HTTP: what the customer's order page asks the real route is what its Save stores.
 * portal-edit-total.bodies.json is one table for two tests. The page's own (page.edit-total.test.tsx) opens each row's
 * `lines`, captures the question and the Save, and both must be `sends`, whole. This one stores the same lines, checks
 * that the page's own read gives them, and sends that very body; only the ids are put in. No body is written here.
 * SAFETY: one throwaway `qa-w3129-*` tenant (`assertTestTenant` in `buildOrderStockWorld`), wiped in `afterAll`.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { INestApplication, Logger } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { sumSignedMoney } from "@routeflow/pricing";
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

type Product = Record<"price" | "perPiece", number> &
  Record<"unitsPerBox" | "casePrice", number | null>;
type Body = { items: { productId: string; qty: number; orderItemId?: string }[] };
type Row = {
  what: string;
  products: Record<string, Product>;
  deal: { type: string; value: number; minQty: number } | null;
  taxRate: string | null;
  order: Record<"subtotal" | "tax" | "shippingFee" | "discount" | "total", number>;
  lines: Record<string, any>[];
  sends: Body;
  /** The Save when nothing was changed; the page asks nothing then. */
  untouched?: Body;
  answer: { lines: { productId: string | null }[] };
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
    const all = { id: "d", scope: "ALL", category: null, productIds: [] };
    Object.assign(w.orders, {
      systemConfig: config,
      promotionsService: {
        activeForCatalog: async () => (now.deal ? [{ ...all, ...now.deal }] : []),
      },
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

  let made = 0;
  const makeProduct = async ({ price, unitsPerBox, casePrice, perPiece }: Product) => {
    const id = await w.product(`p${++made}`, 100_000); // the name is unique in a business
    const rate = { taxType: "EXCISE_PER_UNIT", rate: perPiece };
    const cat =
      perPiece &&
      (await w.prisma.trackedCategory.create({ data: { ...T, name: `c${made}`, ...rate } as any }));
    const trackedCategoryId = cat ? cat.id : null;
    const data = { pricePerUnit: price, unitsPerBox, trackedCategoryId };
    await w.prisma.product.update({ where: { id }, data });
    if (casePrice != null)
      await w.prisma.productUnit.create({
        data: { ...T, productId: id, label: "Case", factorToBase: 12, price: casePrice },
      });
    const trio = { categoryTaxType: rate.taxType, categoryTaxRate: rate.rate };
    return {
      id,
      sold: cat ? { trackedCategoryId, ...trio, categoryPriceIncludesTax: false } : {},
    };
  };
  const call = (method: "get" | "post" | "patch", url: string) =>
    request(app.getHttpServer())[method](url).set("X-Tenant-Slug", w.slug);
  const num = (v: unknown) => (v == null ? null : Number(v));

  /** Stores the row's order, and reads it as the page does. */
  const open = async (row: Row) => {
    now = row;
    const products: Record<string, Awaited<ReturnType<typeof makeProduct>>> = {};
    for (const [key, p] of Object.entries(row.products)) products[key] = await makeProduct(p);
    const { discount, subtotal, tax, shippingFee, total } = row.order;
    const order = await w.prisma.order.create({
      data: {
        ...{ ...T, customerId: w.customerId, orderNumber: `ORD-${++made}`, status: "PENDING" },
        ...{ subtotal, tax, shippingFee, total, discountAmount: discount },
      } as any,
    });
    await w.prisma.orderItem.createMany({
      data: row.lines.map(({ id: _id, productId, ...line }, position) => ({
        ...{ ...T, orderId: order.id, position, ...line },
        ...{
          productId: productId && products[productId].id,
          ...(productId && products[productId].sold),
        },
      })) as any,
    });
    const url = `/buyer/orders/${order.id}`;
    const { status, body: read } = await call("get", url);
    expect(status).toBe(200);
    // the page's test opens the row's lines: they are what this read gives
    const shape = (l: any, pack: unknown) => ({
      ...{ qty: num(l.qty), boxes: num(l.boxes), pieces: num(l.pieces) },
      ...{ unitsPerBox: num(l.unitsPerBox), unitLabel: l.unitLabel ?? null, pack: num(pack) },
      ...{ unitPrice: num(l.unitPrice), subtotal: num(l.subtotal), priceType: l.priceType },
      ...{ free: num(l.promoFreeUnits ?? 0), levy: num(l.categoryTaxAmount) },
    });
    expect(read.lineItems.map((l: any) => shape(l, l.product?.unitsPerBox))).toEqual(
      row.lines.map((l) => shape(l, row.products[l.productId]?.unitsPerBox)),
    );
    expect(
      [read.subtotal, read.tax, read.shippingFee, read.discountAmount, read.total].map(num),
    ).toEqual([subtotal, tax, shippingFee, discount, total]);
    const lineId = (key: string) => read.lineItems[row.lines.findIndex((l) => l.id === key)].id;
    /** The page's body, with this order's ids and revision for the table's. */
    const real = (body: Body) => ({
      ...body,
      items: body.items.map((i) => ({
        ...{ ...i, productId: products[i.productId].id },
        ...(i.orderItemId ? { orderItemId: lineId(i.orderItemId) } : {}),
      })),
      expectedRevisionNumber: read.revisionNumber,
    });
    const answered = {
      ...row.answer,
      lines: row.answer.lines.map((l) => ({
        ...{ ...l, id: expect.any(String), productId: l.productId && products[l.productId].id },
      })),
    };
    return { url, orderId: order.id, real, answered };
  };
  /** The stored order, in the answer's own shape. */
  const stored = async (orderId: string) => {
    const o = await w.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    const lines = await w.prisma.orderItem.findMany({
      where: { orderId, status: { not: "CANCELLED" } },
      orderBy: { position: "asc" },
    });
    return {
      ...{ subtotal: Number(o.subtotal), tax: Number(o.tax), total: Number(o.total) },
      ...{ shippingFee: Number(o.shippingFee ?? 0), discount: Number(o.discountAmount ?? 0) },
      categoryTax: sumSignedMoney(lines.map((l) => Number(l.categoryTaxAmount ?? 0))),
      lines: lines.map((l) => ({
        ...{ id: l.id, productId: l.productId, qty: Number(l.qty), unitPrice: Number(l.unitPrice) },
        ...{ freeUnits: l.promoFreeUnits ?? 0, subtotal: Number(l.subtotal) },
      })),
    };
  };

  it.each(ROWS)("$what: the page's question, then its Save, are both the answer", async (row) => {
    const { url, orderId, real, answered } = await open(row);
    const before = await stored(orderId);
    const asked = await call("post", `${url}/items/total`).send(real(row.sends));
    expect([asked.status, asked.body]).toEqual([200, answered]);
    expect(await stored(orderId)).toEqual(before);
    const saved = await call("patch", `${url}/items`).send(real(row.sends));
    expect([saved.status, saved.body.code]).toEqual([200, undefined]);
    expect(await stored(orderId)).toEqual(answered);
  });

  it.each(ROWS.filter((r) => r.untouched))(
    "$what: a Save with nothing changed moves no money",
    async (row) => {
      const { url, orderId, real } = await open(row);
      const { lines, ...head } = await stored(orderId);
      const saved = await call("patch", `${url}/items`).send(real(row.untouched!));
      expect([saved.status, saved.body.code]).toEqual([200, undefined]);
      const kept = lines.map((l) => ({ ...l, id: expect.any(String) }));
      expect(await stored(orderId)).toEqual({ ...head, lines: kept });
    },
  );

  // the page has no field for either; its body, with one put in
  it.each([{ unitPrice: 5 }, { notes: "ring twice" }])(
    "%j is not the customer's to send: refused by both, nothing stored",
    async (extra) => {
      const { url, orderId, real } = await open(ROWS[0]);
      const before = await stored(orderId);
      const body = real(ROWS[0].sends);
      Object.assign(body.items[0], extra);
      for (const sent of [call("post", `${url}/items/total`), call("patch", `${url}/items`)]) {
        const { status, body: refusal } = await sent.send(body);
        expect([status, refusal.code]).toEqual([400, "BUYER_EDIT_INPUT_NOT_ALLOWED"]);
      }
      expect(await stored(orderId)).toEqual(before);
    },
  );
});
