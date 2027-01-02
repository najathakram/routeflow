/**
 * W-3985, real Postgres, real Orders, Invoices, Returns and credit memo services: an order line of 24 loose pieces at 3.50
 * (84.00), a first box size of 4 typed afterwards, then the bill. The bill counts pieces, so a return gives 3.50 a piece and
 * 84.00 for all of it, never 0.88 and 21.00. The bill's own amount is the same either way. Every size is typed through the real
 * saves: the product page, the variants table and Import's Finish setup.
 *
 * SAFETY: throwaway `qa-w3985-<run>-<n>` tenants approved by `assertTestTenant`; `afterAll` deletes exactly those.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { Test } from "@nestjs/testing";
import { AuditService } from "../audit/audit.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { BuyerController } from "../buyer/buyer.controller";
import { EncryptionService } from "../common/encryption.service";
import { IdempotencyService } from "../common/idempotency.service";
import { describeDb } from "../common/testing/db-spec";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { toHeadroomLine } from "../credit-notes/line-credit-headroom";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { NumberingService } from "../import/numbering.service";
import { VariantResolutionService } from "../import/variant-resolution.service";
import { latestEditRevisionNumber } from "../orders/order-revisions";
import { OrdersController } from "../orders/orders.controller";
import { stampTypedPrices } from "../orders/typed-prices";
import { PrismaService } from "../prisma/prisma.service";
import { ProductFamiliesService } from "../products/product-families.service";
import { ProductsService } from "../products/products.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { InlineReturnsQuoteService } from "../returns/inline-returns-quote.service";
import { InlineReturnsService } from "../returns/inline-returns.service";
import { ReturnsService } from "../returns/returns.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import {
  buildInvoiceLedHarness,
  deleteTestTenants,
} from "./correction/testing/invoice-led-db-harness";
import { SIZES_MARKED_SINCE } from "./loose-line-pack";
import { UpdateFromOrderService } from "./update-from-order";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const MINUTE_AGO = () => new Date(Date.now() - 60_000);
/** The product page's answers ("one piece", "one box": Pieces, and what the prices were for), or a door that asks nothing. */
type Answer = "box" | "piece" | "one piece" | "one box" | "variants table" | "finish setup";
type Change = { line?: object; product?: object };

describeDb("W-3985: pieces ordered before the box size are billed in pieces", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  let db: any;
  let quotes: InlineReturnsQuoteService;
  let inline: any;
  let products: ProductsService;
  let families: ProductFamiliesService;
  let seq = 0;
  let numbers = 0;
  const created: string[] = [];

  beforeAll(async () => {
    SIZES_MARKED_SINCE.setTime(0); // never by the clock: the real date has its rows in loose-line-pack.spec.ts
    h = await buildInvoiceLedHarness();
    db = h.prisma;
    const gateway = new Proxy(
      {},
      { get: (_t, p) => (p === "then" || typeof p === "symbol" ? undefined : jest.fn()) },
    );
    const numbering = { reserveNext: async () => `N-W3985-${RUN}-${++numbers}` };
    const mod = await Test.createTestingModule({
      providers: [
        ...[CreditNotesService, RegulatedLedgerService, CommissionEngineService, AuditService],
        { provide: PrismaService, useValue: h.prisma },
        { provide: EntitlementsService, useValue: { hasFlag: async () => false } },
        { provide: RouteFlowGateway, useValue: gateway },
        { provide: NumberingService, useValue: numbering },
      ],
    }).compile();
    const noKey = new EncryptionService({ get: () => undefined } as any);
    quotes = new InlineReturnsQuoteService(h.prisma, new SystemConfigService(h.prisma, noKey));
    inline = Object.assign(Object.create(InlineReturnsService.prototype), {
      ...{ prisma: h.prisma, gateway, numbering, quoteService: quotes },
      ledger: mod.get(RegulatedLedgerService),
      creditNotes: mod.get(CreditNotesService),
      addonService: { hasAddon: async () => true },
      idempotency: new IdempotencyService(),
    });
    const pages = await Test.createTestingModule({
      providers: [
        ...[ProductsService, ProductFamiliesService],
        { provide: PrismaService, useValue: h.prisma },
        { provide: TenantContextService, useValue: h.tenantCtx },
        { provide: FeatureConfigService, useValue: h.orders.featureConfig },
      ],
    })
      .useMocker(() => ({
        // what a product save asks of the modules it doesn't change here: nothing is on, nothing is listed
        ...{ get: async () => null, getAll: async () => ({}), hasAddon: async () => false },
        ...{
          presignedUrls: async () => [],
          emitProductUpdated: () => undefined,
          log: async () => undefined,
        },
      }))
      .compile();
    products = pages.get(ProductsService);
    families = pages.get(ProductFamiliesService);
  }, 120_000);
  afterAll(async () => {
    if (h) await deleteTestTenants(h.prisma, created);
    await h?.prisma.$disconnect();
  }, 120_000);

  /** A confirmed order of 24 loose pieces at 3.50, made a minute ago; `line` and `product` change it. */
  async function seed({ line = {}, product = {} }: Change = {}, leftStock = 24) {
    seq += 1;
    const slug = assertTestTenant(`qa-w3985-${RUN}-${seq}`, "loose-line-pack.db.spec.ts");
    const tenantId: string = (await db.tenant.create({ data: { slug, name: `Acme ${slug}` } })).id;
    created.push(tenantId);
    await db.tenantFeatureConfig.create({
      data: { tenantId, featureKey: "invoice_edit_before_delivery", mode: "on", reason: "test" },
    });
    const user = (role: string) =>
      db.user.create({
        data: { email: `${role}-${slug}@example.invalid`, username: role + slug, role, tenantId },
      });
    const staff = await user("TENANT_ADMIN");
    const buyer = await user("CUSTOMER");
    const customer = await db.customer.create({
      data: { userId: buyer.id, businessName: "Acme Retail", contactName: "T", tenantId },
    });
    const goods = { name: "Acme widget", unit: "ea", pricePerUnit: 3.5, currentStock: 500 };
    const { id: productId } = await db.product.create({ data: { ...goods, ...product, tenantId } });
    const order = await db.order.create({
      data: { tenantId, customerId: customer.id, status: "CONFIRMED", subtotal: 84, total: 84 },
    });
    const addLine = (data: object) =>
      db.orderItem.create({
        data: { tenantId, orderId: order.id, productId, status: "PENDING", ...data },
      });
    const pieces = { qty: 24, unitPrice: 3.5, subtotal: 84, createdAt: MINUTE_AGO() };
    const item = await addLine({ ...pieces, ...line });
    if (leftStock) await h.bookSale(tenantId, order.id, [{ productId, qty: leftStock }]);
    const as = { role: "TENANT_ADMIN" };
    const principal = (role = as.role): any => ({
      ...{ sub: role === "CUSTOMER" ? buyer.id : staff.id, username: "a", role, status: "ACTIVE" },
      ...{ forcePasswordChange: false, tenantId, tenantSlug: slug },
    });
    const run = <T>(fn: () => Promise<T>) => h.tenantCtx.run(tenantId, fn) as Promise<T>;
    return {
      as,
      tenantId,
      productId,
      customerId: customer.id,
      order,
      item,
      addLine,
      principal,
      run,
    };
  }
  type Seeded = Awaited<ReturnType<typeof seed>>;

  /** The product page's Save. */
  const save = (s: Seeded, dto: object) =>
    s.run(() =>
      products.update(s.productId, dto as any, {
        ...{ packPrecondition: "internal", costVia: "STAFF", actorId: s.principal().sub },
        viewer: s.principal(),
      }),
    );
  /** The first box size, through the door its answer comes from. */
  const size = async (s: Seeded, answer: Answer, unitsPerBox = 4): Promise<unknown> => {
    if (answer === "one piece" || answer === "one box")
      return save(s, { unitsPerBox, packReading: "piece", priceAnswer: answer.slice(4) });
    if (answer === "box" || answer === "piece")
      return save(s, { unitsPerBox, packReading: answer });
    if (answer === "finish setup") {
      const setup = new VariantResolutionService(h.prisma, products, {} as never);
      return s.run(() => setup.completeSetup(s.productId, { unitsPerBox }));
    }
    const { tenantId, productId } = s;
    const goods = { name: "Acme family", kind: "FAMILY", unit: "ea", pricePerUnit: 3.5 };
    const family = await db.product.create({ data: { ...goods, tenantId } });
    const data = { kind: "VARIANT", parentProductId: family.id, variantName: "Mint" };
    await db.product.update({ where: { id: productId }, data });
    const update = [{ id: productId, unitsPerBox }];
    return s.run(() => families.updateVariants(family.id, { update } as any, null));
  };
  /** A size cleared, set to 1, or changed later: nobody is asked. */
  const plainSize = (s: Seeded, unitsPerBox: number | null) => save(s, { unitsPerBox });

  const bill = (s: Seeded) => s.run(() => h.invoicesService.createInvoiceFromOrder(s.order.id));
  const billPart = (s: Seeded, qty: number) =>
    s.run(() =>
      h.invoicesService.createPartialFromOrder(s.order.id, {
        items: [{ orderItemId: s.item.id, qty }],
      } as any),
    );
  const send = (s: Seeded) =>
    db.invoice.updateMany({ where: { orderId: s.order.id }, data: { status: "SENT" } });
  const deliver = async (s: Seeded) => {
    await send(s);
    await db.order.update({ where: { id: s.order.id }, data: { status: "DELIVERED" } });
  };
  const billed = async (s: Seeded) => {
    const invoice = { orderId: s.order.id };
    const rows = await db.invoiceItem.findMany({
      where: { invoice },
      orderBy: [{ invoice: { invoiceNumber: "asc" } }, { createdAt: "asc" }, { position: "asc" }],
    });
    return rows as any[];
  };
  /** What the bill's lines say: [count, size, amount]. */
  const lines = async (s: Seeded) =>
    (await billed(s)).map((r) => [Number(r.qty), r.unitsPerBox, Number(r.subtotal)]);

  /** The same with the boxes and the price. */
  const printed = async (s: Seeded) =>
    (await billed(s)).map((r) => [Number(r.qty), r.boxes, r.unitsPerBox, Number(r.unitPrice)]);

  /** The credit for `pieces`, asked at the counter. */
  const quote = async (s: Seeded, pieces: number, boxes = 0) => {
    const dto: any = {
      customerId: s.customerId,
      items: [{ productId: s.productId, boxes, pieces }],
    };
    return (await s.run(() => quotes.quote(dto, s.principal()))).total;
  };
  /** The credit memo that the same return saves. */
  const credit = async (s: Seeded, pieces: number) => {
    const dto = {
      ...{ customerId: s.customerId, orderId: s.order.id, resolution: "STORE_CREDIT" },
      items: [{ productId: s.productId, qty: pieces, boxes: 0, pieces }],
      returnKey: `w3985-${RUN}-${++numbers}`,
    };
    const r: any = await s.run(() => inline.capture(dto, s.principal()));
    return Number((r.ret ?? r).creditSubtotal);
  };
  /** One piece and all 24, as quoted, and all 24 as saved. */
  const returned = async (s: Seeded, all = 24) => {
    await deliver(s);
    return [await quote(s, 1), await quote(s, all), await credit(s, all)];
  };
  /** The standard return of `qty` of the product: its credit, and why there is none. */
  const standard = async (s: Seeded, qty: number) => {
    await deliver(s);
    const service = h.module.get(ReturnsService);
    const dto = {
      orderId: s.order.id,
      reason: "DAMAGED",
      items: [{ productId: s.productId, qty }],
    };
    const { sub, role } = s.principal();
    return s.run(async () => {
      const ret: any = await service.create(dto, sub, role).catch((e: any) => e.response ?? e);
      if (!ret.id) return [ret.code ?? String(ret)];
      const seen: any = await (service as any).findOne(ret.id);
      return [Number(seen.refundEstimate), seen.refundEstimateReason];
    });
  };

  const byOrder = (s: Seeded, change: object) =>
    s.run(() =>
      h.orders.updateOrderItems(
        s.order.id,
        { replaceAll: false, items: [{ id: s.item.id, ...change }], ackSentRevert: true },
        s.principal(),
      ),
    );
  /** The invoice page's Save with a new count on its one line. */
  const byInvoice = async (s: Seeded, qty: number, change: object = {}) => {
    const inv = await db.invoice.findFirstOrThrow({
      where: { orderId: s.order.id },
      include: { items: true },
    });
    const [{ id, productId, description, unitPrice }] = inv.items;
    const dto: any = {
      items: [{ id, productId, description, qty, unitPrice: Number(unitPrice), ...change }],
      expectedUpdatedAt: inv.updatedAt.toISOString(),
      expectedOrderRevisionNumber: await latestEditRevisionNumber(db, s.order.id),
    };
    if (h.switchOn.has(s.tenantId) && qty < Number(inv.items[0].qty))
      dto.shippedLines = [{ orderItemId: s.item.id, answer: "CAME_BACK" }];
    await s.run(() => h.invoicesService.update(inv.id, dto, s.principal()));
  };
  /** The order has another count than its draft, which then takes it. */
  const updateFromOrder = async (s: Seeded, qty: number, line: object = {}) => {
    const subtotal = qty * 3.5;
    await db.orderItem.update({ where: { id: s.item.id }, data: { qty, subtotal, ...line } });
    await db.order.update({ where: { id: s.order.id }, data: { subtotal, total: subtotal } });
    const { id } = await db.invoice.findFirstOrThrow({ where: { orderId: s.order.id } });
    await s.run(async () => {
      const service = new UpdateFromOrderService(h.prisma, h.invoicesService);
      const choices = { [(await service.preview(id)).rows[0].key]: "USE_ORDER" as const };
      const p = await service.preview(id, choices);
      const seen = { expectedNewTotal: p.newInvoiceTotal!, expectedOrderTotal: p.orderTotalAfter! };
      await service.apply(
        id,
        { choices, expectedUpdatedAt: p.updatedAt, ...seen },
        s.principal().sub,
      );
    });
  };
  const orderLine = async (s: Seeded) => {
    const [l] = await db.orderItem.findMany({
      where: { orderId: s.order.id, status: { not: "CANCELLED" } },
    });
    return [Number(l.qty), l.unitsPerBox, Number(l.unitPrice)];
  };
  /** A credit memo on the bill's one line, of one piece unless said; `lump`: it names no line. */
  const creditOne = async (s: Seeded, amount = 3.5, lump = false) => {
    const [row] = await billed(s);
    const line = { invoiceItemId: row.id, qty: 1, amount, tenantId: s.tenantId };
    await db.creditNote.create({
      data: {
        ...{
          tenantId: s.tenantId,
          customerId: s.customerId,
          invoiceId: row.invoiceId,
          amount,
        },
        ...{ creditNoteNumber: `CM-W3985-${RUN}-${++numbers}`, status: "ISSUED", reason: "RETURN" },
        ...(lump ? {} : { items: { create: [line] } }),
      },
    });
  };

  it.each([
    ["1 the product page, Pieces", "piece", 1, [3.5, 84, 84]],
    ["1 the product page, Pieces, the prices for one piece too", "one piece", 1, [3.5, 84, 84]],
    ["2 the variants table", "variants table", 1, [3.5, 84, 84]],
    ["3 Import's Finish setup", "finish setup", 1, [3.5, 84, 84]],
    ["10 guard: Boxes answered", "box", 4, [0.88, 21, 21]],
    ["10 guard: Pieces, and the prices were for a box", "one box", 4, [0.88, 21, 21]],
    ["11 guard: no size", null, null, [3.5, 84, 84]],
  ] as const)(
    "row %s",
    async (_what, answer, stored, credits) => {
      const s = await seed();
      if (answer) await size(s, answer);
      await bill(s);
      expect({ bill: await lines(s), credits: await returned(s) }).toEqual({
        bill: [[24, stored, 84]],
        credits,
      });
    },
    90_000,
  );

  it("row 4: the most that can be credited on the line, and the units on the ledger", async () => {
    const s = await seed();
    const category = await db.trackedCategory.create({
      data: { tenantId: s.tenantId, name: "Tobacco" },
    });
    const data = { trackedCategoryId: category.id };
    await db.product.update({ where: { id: s.productId }, data });
    await db.orderItem.update({ where: { id: s.item.id }, data });
    await size(s, "piece");
    await bill(s);
    const product = await db.product.findUnique({ where: { id: s.productId } });
    const line = toHeadroomLine({ ...(await billed(s))[0], product });
    const rows = await db.regulatedSalesLedger.findMany({ where: { tenantId: s.tenantId } });
    const units = rows.map((r: any) => Number(r.unitBasisQty));
    expect([line.qty * line.piecesPerQty!, units]).toEqual([24, [24]]);
  }, 90_000);

  it("row 5: billed in parts of 10 and 14, each part returned in full", async () => {
    const s = await seed();
    await size(s, "piece");
    await billPart(s, 10);
    await billPart(s, 14);
    await deliver(s);
    const bills = await lines(s);
    const [first, second] = [await credit(s, 10), await credit(s, 14)];
    expect({ bills, credits: [first, second].sort() }).toEqual({
      bills: [
        [10, 1, 35],
        [14, 1, 49],
      ],
      credits: [35, 49],
    });
  }, 90_000);

  it.each(["DRAFT", "SENT"])(
    "row 6: billed (%s) before the size, then the order goes from 24 to 20",
    async (status) => {
      const s = await seed();
      await bill(s);
      if (status === "SENT") await send(s);
      await size(s, "piece");
      await byOrder(s, { qty: 20 });
      const once = await lines(s);
      await byOrder(s, { qty: 20 });
      expect([once, await lines(s)]).toEqual([[[20, 1, 70]], [[20, 1, 70]]]);
    },
    90_000,
  );

  // fewer pieces on a credited line is refused with or without a size, so the order grows here
  it("row 7: billed and sent before the size, one piece credited: two edits of the order save", async () => {
    const s = await seed();
    await bill(s);
    await send(s);
    await creditOne(s);
    await size(s, "piece");
    await byOrder(s, { qty: 26 });
    await byOrder(s, { qty: 28 });
    expect(await lines(s)).toEqual([[28, 1, 98]]);
  }, 90_000);

  it("row 22 guard: as row 7, with Boxes at 4, cleared, then Pieces at 6: both edits save", async () => {
    const s = await seed();
    await bill(s);
    await send(s);
    await creditOne(s);
    await size(s, "box");
    await plainSize(s, null);
    await size(s, "piece", 6);
    await byOrder(s, { qty: 26 });
    await byOrder(s, { qty: 28 });
    expect(await lines(s)).toEqual([[28, 6, 98]]);
  }, 90_000);

  // before delivery the order changes first and the draft is made again; after it the invoice's own line is written
  it.each(["CONFIRMED", "DELIVERED"])(
    "row 8 (%s): the count changed on the draft invoice from 24 to 23, and all of it returned",
    async (status) => {
      const s = await seed();
      await size(s, "piece");
      await bill(s);
      await db.order.update({ where: { id: s.order.id }, data: { status } });
      await byInvoice(s, 23);
      const once = await lines(s);
      await byInvoice(s, 23);
      expect([once, await lines(s), await returned(s, 23)]).toEqual([
        [[23, 1, 80.5]],
        [[23, 1, 80.5]],
        [3.5, 80.5, 80.5],
      ]);
    },
    90_000,
  );

  // Update from order copies the invoice's lines back onto the order
  it.each([
    ["a count typed on the invoice", (s: Seeded) => byInvoice(s, 23)],
    ["Update from order", (s: Seeded) => updateFromOrder(s, 23)],
  ])(
    "row 9: after %s the order line has no size, and keeps its hand-set price when the customer saves",
    async (_what, change) => {
      const byHand = {
        ...{ priceType: "DISCOUNTED", originalPrice: 4, overrideReason: "agreed price" },
        overriddenBy: "staff",
      };
      const s = await seed({ line: byHand, product: { pricePerUnit: 4 } });
      await size(s, "piece");
      await bill(s);
      await change(s);
      const [qty, unitsPerBox] = await orderLine(s);
      const items = [{ productId: s.productId, qty, orderItemId: s.item.id }];
      await s.run(() =>
        h.orders.updateOrderItems(
          s.order.id,
          { items, namesLines: true },
          s.principal("CUSTOMER"),
          { buyerLineIds: true },
        ),
      );
      const after = await orderLine(s);
      expect([unitsPerBox, after[2]]).toEqual([null, 3.5]);
    },
    90_000,
  );

  it("row 12 guard: 24 boxes ordered after the size bill at the size of the day, also after a later 4 to 6", async () => {
    const got: unknown[] = [];
    for (const later of [4, 6]) {
      const s = await seed({ line: { createdAt: new Date(Date.now() + 60_000) } });
      await size(s, "piece");
      await plainSize(s, later);
      await bill(s);
      got.push(...(await lines(s)));
    }
    expect(got).toEqual([
      [24, 4, 84],
      [24, 6, 84],
    ]);
  }, 90_000);

  it("row 13 guard: a bill that already stores 4 keeps it when its order is edited", async () => {
    const s = await seed();
    await size(s, "piece");
    await bill(s);
    await db.invoiceItem.updateMany({
      where: { invoice: { orderId: s.order.id } },
      data: { unitsPerBox: 4 },
    });
    await byOrder(s, { qty: 20 });
    expect(await lines(s)).toEqual([[20, 4, 70]]);
  }, 90_000);

  it("row 15: 24 pieces and, added later, 2 boxes of 4 on one order: both sizes, and the standard return", async () => {
    const s = await seed();
    await size(s, "piece");
    await s.addLine({ qty: 2, unitPrice: 14, subtotal: 28, position: 1 });
    await db.order.update({ where: { id: s.order.id }, data: { subtotal: 112, total: 112 } });
    await bill(s);
    const alone = await seed();
    await size(alone, "piece");
    await bill(alone);
    expect({
      bill: (await lines(s)).sort((a, b) => b[0] - a[0]),
      both: await standard(s, 26),
      alone: await standard(alone, 24),
    }).toEqual({
      bill: [
        [24, 1, 84],
        [2, 4, 28],
      ],
      both: [112, null],
      alone: [84, null],
    });
  }, 90_000);

  it("row 16: Boxes at 4, the size cleared, then Pieces at 6: today's size, as before", async () => {
    const s = await seed();
    await size(s, "box");
    await plainSize(s, null);
    await size(s, "piece", 6);
    await bill(s);
    expect(await lines(s)).toEqual([[24, 6, 84]]);
  }, 90_000);

  it("row 17: another business's answer on its own product is not read", async () => {
    const [s, other] = [await seed(), await seed()];
    await size(other, "piece");
    await db.product.update({ where: { id: s.productId }, data: { unitsPerBox: 4 } }); // no row of its own
    await bill(s);
    expect(await lines(s)).toEqual([[24, 4, 84]]);
  }, 90_000);

  it.each([1, null])(
    "row 18 guard: 2 boxes of 24 sold, and the size since is %s: as before",
    async (today) => {
      const got: unknown[] = [];
      for (const billedFirst of [true, false]) {
        const s = await seed({
          product: { unitsPerBox: 24 },
          line: { qty: 2, unitPrice: 42, createdAt: MINUTE_AGO() },
        });
        if (billedFirst) await bill(s);
        await plainSize(s, today);
        if (!billedFirst) await bill(s);
        got.push([await lines(s), await returned(s, 2)]);
      }
      expect(got).toEqual([
        [[[2, 24, 84]], [1.75, 3.5, 3.5]],
        [[[2, today, 84]], [42, 84, 84]],
      ]);
    },
    90_000,
  );

  it("row 19: 2 of 6 returned, then the invoice and the order saved as they are", async () => {
    const s = await seed({ line: { qty: 6, subtotal: 21 } }, 6);
    await db.order.update({ where: { id: s.order.id }, data: { subtotal: 21, total: 21 } });
    await size(s, "piece");
    await bill(s);
    await deliver(s);
    const part = await credit(s, 2);
    await byInvoice(s, 6);
    const once = await lines(s);
    await byOrder(s, { qty: 6 });
    expect([part, once, await lines(s), await credit(s, 4)]).toEqual([
      7,
      [[6, 1, 21]],
      [[6, 1, 21]],
      14,
    ]);
  }, 90_000);

  it.each(["Each", "Piece"])(
    "row 20 guard: a line sold by a unit named %s, its size 1, as before",
    async (unitLabel) => {
      const s = await seed({ line: { unitLabel, unitsPerBox: 1 } });
      await size(s, "piece");
      await bill(s);
      expect([await lines(s), await returned(s)]).toEqual([[[24, 1, 84]], [3.5, 84, 84]]);
    },
    90_000,
  );

  it("row 21: Boxes at 4, then at 6, also with Pieces at 12 after them: today's size, as before", async () => {
    const got: unknown[] = [];
    for (const last of [null, 12]) {
      const s = await seed();
      await size(s, "box");
      await plainSize(s, null);
      await size(s, "box", 6);
      if (last) {
        await plainSize(s, null);
        await size(s, "piece", last);
      }
      await bill(s);
      got.push(...(await lines(s)));
    }
    expect(got).toEqual([
      [24, 6, 84],
      [24, 12, 84],
    ]);
  }, 90_000);

  it.each([
    ["Pieces at 4", 4, "a second order"],
    ["Pieces at 4", 4, "the same order"],
    ["Boxes at 4, cleared, Pieces at 6", 6, "a second order"],
    ["Boxes at 4, cleared, Pieces at 6", 6, "the same order"],
  ])(
    "row 23: 24 pieces, %s, and 2 boxes of %i on %s: the counter takes both",
    async (_w, n, on) => {
      const s = await seed();
      if (n === 6) {
        await size(s, "box");
        await plainSize(s, null);
      }
      await size(s, "piece", n);
      const two = { qty: 2 * n, boxes: 2, pieces: 0, unitsPerBox: n, unitPrice: 3.5 * n };
      const line = { ...two, subtotal: 7 * n };
      if (on === "the same order") await s.addLine({ ...line, position: 1 });
      await bill(s);
      await deliver(s);
      if (on === "a second order") {
        const { tenantId, productId, customerId } = s;
        const second = await db.order.create({
          data: {
            ...{ tenantId, customerId, status: "CONFIRMED", subtotal: 7 * n, total: 7 * n },
            lineItems: { create: [{ ...line, tenantId, productId, status: "PENDING" }] },
          },
        });
        await bill({ ...s, order: second });
        await deliver({ ...s, order: second });
      }
      const got = [await quote(s, 1), await quote(s, 0, 2), await quote(s, 24)];
      if (n === 4) return expect(got).toEqual([3.5, 28, 84]);
      // as master: it saves, and two lines billed at the same instant are credited in either order
      return expect([
        [3.5, 42, 49],
        [0.58, 7, 14],
      ]).toContainEqual(got);
    },
    90_000,
  );

  it.each(["DRAFT", "SENT", "Update from order"])(
    "row 24 (%s): billed as pieces, then 6 boxes at 14.00: the bill says 6 boxes",
    async (how) => {
      const s = await seed();
      await size(s, "piece");
      await bill(s);
      const boxes = { boxes: 6, pieces: 0, unitPrice: 14 };
      if (how === "SENT") await send(s);
      if (how !== "Update from order") await byOrder(s, boxes);
      else await updateFromOrder(s, 24, { ...boxes, unitsPerBox: 4 });
      const once = await printed(s);
      await byOrder(s, { boxes: 6, pieces: 0 });
      const twice = await printed(s);
      await byOrder(s, { boxes: 0, pieces: 23 });
      expect([once, twice, await printed(s), await returned(s, 23)]).toEqual([
        [[24, 6, 4, 14]],
        [[24, 6, 4, 14]],
        [[23, 5, 4, 14]],
        [3.5, 80.5, 80.5],
      ]);
    },
    90_000,
  );

  it.each([
    // the customer saw 24 pieces at 3.50 (84.00): 20 of them are 70.00, never 20 boxes at 14.00 (W-2973 keeps the 3.50)
    ["the customer, 20: still pieces at 3.50", 20, 3.5, 1],
    ["the customer, 28: still pieces at 3.50", 28, 3.5, 1],
    ["the office, 6: 14.00 a box, counted in boxes", 6, 14, 4],
    ["another product, 20: 14.00 a box, counted in boxes", 20, 14, 4],
  ])(
    "row 25: changed after the answer by %s",
    async (who, qty, price, pack) => {
      const s = await seed();
      const goods = { name: "Acme gadget", unit: "ea", pricePerUnit: 3.5, currentStock: 500 };
      const other = await db.product.create({ data: { ...goods, tenantId: s.tenantId } });
      const sold = who.startsWith("another") ? { ...s, productId: other.id } : s;
      await size(sold, "piece");
      if (who.startsWith("the customer")) {
        const where = { id: s.productId };
        await db.product.update({ where, data: { pricePerUnit: 14 } });
        const items = [{ productId: s.productId, qty, orderItemId: s.item.id }];
        const dto = { items, namesLines: true };
        await s.run(() =>
          h.orders.updateOrderItems(s.order.id, dto, s.principal("CUSTOMER"), {
            buyerLineIds: true,
          }),
        );
      } else
        await byOrder(s, {
          ...{ qty, unitPrice: 14 },
          ...(sold === s ? {} : { substituteProductId: other.id }),
        });
      await bill(s);
      const all = qty * price;
      expect([await lines(s), await returned(sold, qty * pack)]).toEqual([
        [[qty, pack, all]],
        [3.5, all, all],
      ]);
    },
    90_000,
  );

  it.each([
    ["cleared", null, "piece", 24, 2, 48],
    ["set to 1, Finish setup", 1, "finish setup", 24, 2, 48],
    ["cleared, then 12", null, "piece", 12, 2, 48],
    ["cleared, the order changed to 3 between", null, "piece", 24, 3, 48],
    ["cleared, an order without stock rows", null, "piece", 24, 2, 0],
  ] as const)(
    "row 26: 2 boxes of 24, the size %s and set again: still boxes",
    async (_what, none, reading, again, qty, out) => {
      const line = { qty: 2, unitPrice: 42, createdAt: MINUTE_AGO() };
      const s = await seed({ line, product: { unitsPerBox: 24, pricePerUnit: 42 } }, out);
      await plainSize(s, none);
      if (qty !== 2) await byOrder(s, { qty });
      await size(s, reading, again);
      await bill(s);
      const all = qty * 42;
      expect([await lines(s), await returned(s, qty * again)]).toEqual([
        [[qty, again, all]],
        [42 / again, all, all],
      ]);
    },
    90_000,
  );

  type Row = [string, () => Promise<unknown>, unknown];
  const [BOX4, ONE] = [{ unitsPerBox: 4, pricePerUnit: 14 }, { product: { unitsPerBox: 1 } }];
  const end = async (s: Seeded, all: number) => [await lines(s), await returned(s, all)];
  const refusal = (e: any) => e?.response?.code ?? String(e);
  /** Billed as pieces after the size. */
  const billedAsPieces = async (sent = false) => {
    const s = await seed();
    await size(s, "piece");
    await bill(s);
    if (sent) await send(s);
    return s;
  };
  const at14 = { qty: 6, unitPrice: 14 };
  /** The bill's line tax and total. */
  const taxed = async (s: Seeded) => {
    const [{ categoryTaxAmount, invoiceId }] = await billed(s);
    const { total } = await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    return [Number(categoryTaxAmount), Number(total)];
  };
  /** The customer's other pending order of 24 loose pieces is folded into this one (or this one into it). */
  const mergeTwo = async (s: Seeded) => {
    const { tenantId, customerId, productId } = s;
    await db.order.update({ where: { id: s.order.id }, data: { status: "PENDING" } });
    const line = { tenantId, productId, qty: 24, unitPrice: 3.5, subtotal: 84, status: "PENDING" };
    const data = { tenantId, customerId, status: "PENDING", subtotal: 84, total: 84 };
    const lineItems = { create: [{ ...line, createdAt: MINUTE_AGO() }] };
    await db.order.create({ data: { ...data, lineItems } });
    await s.run(() => h.orders.mergeAllPendingForCustomer(customerId));
    const left = await db.order.findMany({ where: { tenantId, status: "PENDING" } });
    expect(left).toHaveLength(1);
    s.order.id = left[0].id;
  };

  // right now, and wrong on the live version
  it.each<Row>([
    [
      "an order without stock rows",
      async () => {
        const s = await seed({}, 0);
        await size(s, "piece");
        await bill(s);
        return end(s, 24);
      },
      [[[24, 1, 84]], [3.5, 84, 84]],
    ],
    [
      "billed before the size, then 20, saved twice",
      async () => {
        const s = await seed();
        await bill(s);
        await size(s, "piece");
        await byOrder(s, { qty: 20 });
        await byOrder(s, { qty: 20 });
        return end(s, 20);
      },
      [[[20, 1, 70]], [3.5, 70, 70]],
    ],
    [
      "the count cut from 24 to 10 before the bill",
      async () => {
        const s = await seed();
        await size(s, "piece");
        await byOrder(s, { qty: 10 });
        await bill(s);
        return end(s, 10);
      },
      [[[10, 1, 35]], [3.5, 35, 35]],
    ],
    [
      "Pieces at 4, then 6",
      async () => {
        const s = await seed();
        await size(s, "piece");
        await plainSize(s, 6);
        await bill(s);
        return end(s, 24);
      },
      [[[24, 1, 84]], [3.5, 84, 84]],
    ],
    [
      "delivered, the invoice page saves 20 at the same price, twice",
      async () => {
        const s = await billedAsPieces();
        await db.order.update({ where: { id: s.order.id }, data: { status: "DELIVERED" } });
        await byInvoice(s, 20);
        await byInvoice(s, 20);
        return end(s, 20);
      },
      [[[20, 1, 70]], [3.5, 70, 70]],
    ],
    [
      "billed, the size cleared, 6 set, then 20",
      async () => {
        const s = await billedAsPieces();
        await plainSize(s, null);
        await size(s, "piece", 6);
        await byOrder(s, { qty: 20 });
        return end(s, 20);
      },
      [[[20, 1, 70]], [3.5, 70, 70]],
    ],
    [
      "billed, the size cleared, Boxes at 6, then 20",
      async () => {
        const s = await billedAsPieces();
        await plainSize(s, null);
        await size(s, "box", 6);
        await byOrder(s, { qty: 20 });
        return end(s, 20);
      },
      [[[20, 1, 70]], [3.5, 70, 70]],
    ],
    [
      "billed, cleared, Boxes at 6, then 4 at 21.00 a box",
      async () => {
        const s = await billedAsPieces();
        await plainSize(s, null);
        await size(s, "box", 6);
        await byOrder(s, { qty: 4, unitPrice: 21 });
        return returned(s, 24);
      },
      [3.5, 84, 84],
    ],
    [
      "one piece returned at the counter, the return undone, then all of them",
      async () => {
        const s = await billedAsPieces();
        await deliver(s);
        const one = await credit(s, 1);
        const { id } = await db.return.findFirstOrThrow({ where: { tenantId: s.tenantId } });
        await s.run(() => inline.cancel(id, s.principal()));
        return [one, ...(await returned(s))];
      },
      [3.5, 3.5, 84, 84],
    ],
    [
      "sent, 4.00 off the line on the invoice page",
      async () => {
        const s = await billedAsPieces(true);
        h.switchOn.add(s.tenantId);
        await byInvoice(s, 24, { discount: 4 });
        return end(s, 24);
      },
      [[[24, 1, 80]], [3.33, 80, 80]],
    ],
    [
      "two orders of 24 merged, the size typed after that, then billed",
      async () => {
        const s = await seed();
        await mergeTwo(s);
        await size(s, "piece");
        await bill(s);
        return end(s, 48);
      },
      [[[48, 1, 168]], [3.5, 168, 168]],
    ],
    [
      "two orders of 24 merged after the size, then billed (W-4052)",
      async () => {
        const s = await seed();
        await size(s, "piece");
        await mergeTwo(s);
        await bill(s);
        return end(s, 48);
      },
      [[[48, 1, 168]], [3.5, 168, 168]],
    ],
    [
      "24 loose and 3 boxes at 14.00 on one order: the counter takes 1, 24 and all 36",
      async () => {
        const s = await seed();
        await size(s, "piece");
        await s.addLine({ qty: 3, unitPrice: 14, subtotal: 42, position: 1 });
        await bill(s);
        await deliver(s);
        return [await quote(s, 1), await quote(s, 24), await quote(s, 36)];
      },
      [3.5, 84, 126],
    ],
    [
      "billed, cleared, 6 set, then 6 at 14.00: the size of the day 14.00 was chosen (live: 4)",
      async () => {
        const s = await billedAsPieces();
        await plainSize(s, null);
        await size(s, "piece", 6);
        await byOrder(s, at14);
        return lines(s);
      },
      [[6, 6, 84]],
    ],
  ])("row 27: %s", async (_what, run, right) => expect(await run()).toEqual(right), 90_000);

  // the figures of the live version
  it.each<Row>([
    ...[false, true].map((sent): Row => [
      `A: billed as pieces (${sent ? "sent" : "draft"}), then the office saves 6 at 14.00 a box, twice`,
      async () => {
        const s = await billedAsPieces(sent);
        await byOrder(s, at14);
        await byOrder(s, { qty: 6 });
        return end(s, 24);
      },
      [[[6, 4, 84]], [3.5, 84, 84]],
    ]),
    ...["CONFIRMED", "DELIVERED"].map((status): Row => [
      `A: the same on the invoice page, ${status}`,
      async () => {
        const s = await billedAsPieces();
        await db.order.update({ where: { id: s.order.id }, data: { status } });
        await byInvoice(s, 6, { unitPrice: 14 });
        await byInvoice(s, 6, { unitPrice: 14 });
        return end(s, 24);
      },
      [[[6, 4, 84]], [3.5, 84, 84]],
    ]),
    [
      "A: billed before the size, then 20, then 6 at 14.00",
      async () => {
        const s = await seed();
        await bill(s);
        await size(s, "piece");
        await byOrder(s, { qty: 20 });
        await byOrder(s, at14);
        return end(s, 24);
      },
      [[[6, 4, 84]], [3.5, 84, 84]],
    ],
    ...[24, 26].map((qty): Row => [
      `A: one piece credited, then ${qty} at 14.00 saves`,
      async () => {
        const s = await billedAsPieces(true);
        await creditOne(s);
        await byOrder(s, { qty, unitPrice: 14 });
        return lines(s);
      },
      [[qty, 4, qty * 14]],
    ]),
    [
      "A: one piece credited, then 6 at 14.00 is refused",
      async () => {
        const s = await billedAsPieces(true);
        await creditOne(s);
        return byOrder(s, at14).catch(refusal);
      },
      "ORDER_EDIT_BELOW_CREDIT",
    ],
    ...[false, true].map((sent): Row => [
      `A: billed in parts of 10 and 14 (${sent ? "the first sent" : "drafts"}), then 14.00, twice: 8 pieces back`,
      async () => {
        const s = await seed();
        await size(s, "piece");
        await billPart(s, 10);
        if (sent) await send(s);
        await billPart(s, 14);
        await byOrder(s, { qty: 24, unitPrice: 14 });
        await byOrder(s, { qty: 24 });
        const bills = await printed(s);
        await deliver(s);
        return [bills, await quote(s, 8)];
      },
      [
        [
          [10, null, 4, 14],
          [14, null, 4, 14],
        ],
        28,
      ],
    ]),
    ...[5, 12].map((qty): Row => [
      `B: 2 boxes of 4, cleared, 4 again, then ${qty}`,
      async () => {
        const line = { qty: 2, unitPrice: 14, subtotal: 28 };
        const s = await seed({ line, product: BOX4 }, 8);
        await plainSize(s, null);
        await size(s, "piece");
        await byOrder(s, { qty });
        await bill(s);
        return end(s, qty * 4);
      },
      [[[qty, 4, qty * 14]], [3.5, qty * 14, qty * 14]],
    ]),
    [
      "D: Boxes at 4, cleared, Pieces at 6 (right: 3.50, 84.00)",
      async () => {
        const s = await seed();
        await size(s, "box");
        await plainSize(s, null);
        await size(s, "piece", 6);
        await bill(s);
        return end(s, 24);
      },
      [[[24, 6, 84]], [0.58, 14, 14]],
    ],
    ...(
      [
        [{ qty: 24, unitPrice: 3.4 }, 24, [[[24, 1, 81.6]], [3.4, 81.6, 81.6]]],
        [at14, 24, [[[6, 1, 84]], [14, 99.75, 99.75]]],
        [{ qty: 20 }, 20, [[[20, 1, 70]], [3.5, 70, 70]]],
      ] as const
    ).map(([change, all, live]): Row => [
      `H: a size of 1 when billed, then 4: ${change.qty} on the order page, twice`,
      async () => {
        const s = await seed(ONE);
        await bill(s);
        await size(s, "piece");
        await byOrder(s, change);
        await byOrder(s, { qty: change.qty });
        return end(s, all);
      },
      live,
    ]),
    ...(
      [
        [24, 3.4, [3.4, 81.6, 81.6]],
        [6, 14, [14, 99.75, 99.75]],
        [20, 3.5, [3.5, 70, 70]],
      ] as const
    ).map(([qty, price, live]): Row => [
      `H: the same, delivered, ${qty} on the invoice page, twice`,
      async () => {
        const s = await seed(ONE);
        await bill(s);
        await size(s, "piece");
        await db.order.update({ where: { id: s.order.id }, data: { status: "DELIVERED" } });
        await byInvoice(s, qty, { unitPrice: price });
        await byInvoice(s, qty, { unitPrice: price });
        return returned(s, qty === 6 ? 24 : qty);
      },
      live,
    ]),
    [
      "P: blank, set to 1, billed, cleared, size 4, then 24 at 3.40",
      async () => {
        const s = await seed();
        await plainSize(s, 1);
        await bill(s);
        await plainSize(s, null);
        await size(s, "piece");
        await byOrder(s, { qty: 24, unitPrice: 3.4 });
        return end(s, 24);
      },
      [[[24, 1, 81.6]], [3.4, 81.6, 81.6]],
    ],
    [
      "P: Pieces at 4, set to 1, billed, cleared, Pieces at 6, then 24 at 3.40",
      async () => {
        const s = await seed();
        await size(s, "piece");
        await plainSize(s, 1);
        await bill(s);
        await plainSize(s, null);
        await size(s, "piece", 6);
        await byOrder(s, { qty: 24, unitPrice: 3.4 });
        return end(s, 24);
      },
      [[[24, 1, 81.6]], [3.4, 81.6, 81.6]],
    ],
    [
      "I: ordered before this change went live (right: 3.50, 84.00)",
      async () => {
        const s = await seed();
        await size(s, "piece");
        SIZES_MARKED_SINCE.setTime(Date.now());
        await bill(s).finally(() => SIZES_MARKED_SINCE.setTime(0));
        return end(s, 24);
      },
      [[[24, 4, 84]], [0.88, 21, 21]],
    ],
    [
      "billed and sent before the size, nothing saved after it",
      async () => {
        const s = await seed();
        await bill(s);
        await send(s);
        await size(s, "piece");
        return end(s, 24);
      },
      [[[24, null, 84]], [3.5, 84, 84]],
    ],
    [
      "3.50 typed again on the order line after the size (right: 3.50, 84.00)",
      async () => {
        const s = await billedAsPieces();
        await s.run(() => stampTypedPrices(db, s.principal(), { id: s.item.id }));
        await byOrder(s, { qty: 24 });
        return end(s, 24);
      },
      [[[24, 4, 84]], [0.88, 21, 21]],
    ],
    [
      "O: Pieces at 4, cleared, billed",
      async () => {
        const s = await seed();
        await size(s, "piece");
        await plainSize(s, null);
        await bill(s);
        return end(s, 24);
      },
      [[[24, null, 84]], [3.5, 84, 84]],
    ],
    ...[false, true].map((billedFirst): Row => [
      `3.40 a piece typed after the size, ${billedFirst ? "after" : "before"} the bill (right: 3.40, 81.60)`,
      async () => {
        const s = await seed();
        await size(s, "piece");
        if (billedFirst) await bill(s);
        await byOrder(s, { qty: 24, unitPrice: 3.4 });
        if (!billedFirst) await bill(s);
        return end(s, 24);
      },
      [[[24, 4, 81.6]], [0.85, 20.4, 20.4]],
    ]),
  ])(
    "row 28 guard, as live: %s",
    async (_what, run, live) => expect(await run()).toEqual(live),
    90_000,
  );

  it.each([
    // [what, once a size of 1, the order, the size the staff read names, count, price, tax and total as live]
    ["6 at 14.00", false, "DELIVERED", 4, 6, 14, [2.4, 86.4]],
    ["24 at 3.40", false, "DELIVERED", 4, 24, 3.4, [9.6, 91.2]],
    ["24 at 3.40 on a draft", false, "CONFIRMED", 4, 24, 3.4, [9.6, 91.2]],
    ["24 at 3.40, a product once of size 1", true, "DELIVERED", undefined, 24, 3.4, [2.4, 84]],
  ] as const)(
    "a levy of 0.10 a piece, billed as 24 pieces, then %s on the invoice page, twice",
    async (_what, once1, status, named, qty, unitPrice, figures) => {
      const s = await seed();
      const levy = { name: "Levy", taxType: "EXCISE_PER_UNIT", rate: 0.1, priceIncludesTax: false };
      const { id } = await db.trackedCategory.create({ data: { ...levy, tenantId: s.tenantId } });
      const data = { trackedCategoryId: id };
      await db.product.update({ where: { id: s.productId }, data });
      await db.orderItem.update({ where: { id: s.item.id }, data });
      if (once1) await plainSize(s, 1);
      else await size(s, "piece");
      await bill(s);
      if (once1) await size(s, "piece");
      await db.order.update({ where: { id: s.order.id }, data: { status } });
      const inv = await db.invoice.findFirstOrThrow({ where: { orderId: s.order.id } });
      const read = () => s.run(() => h.invoicesService.findOne(inv.id, s.principal()));
      const mark = ((await read()) as any).items[0].packAtNewPrice;
      await byInvoice(s, qty, { unitPrice });
      const first = await taxed(s);
      await byInvoice(s, qty, { unitPrice });
      expect([first, await taxed(s), mark]).toEqual([figures, figures, named]);
    },
    90_000,
  );

  type Press = (s: Seeded) => Promise<unknown>;
  /** The order page: the line it reads, counted in pieces or in boxes, and what its form then sends for a typed count. */
  const onOrderPage = async (s: Seeded, n: number) => {
    const order: any = await s.run(() => h.orders.findOne(s.order.id, s.principal()));
    const li = order.lineItems.find((l: any) => l.id === s.item.id);
    const pack = li.unitsPerBox ?? li.product.unitsPerBox;
    const correct = li.lineEditMode === "CORRECT" ? { correctDelivered: true } : {};
    await byOrder(s, { ...(pack > 1 ? { boxes: n, pieces: 0 } : { qty: n }), ...correct });
  };
  const again = (answer: "piece" | "box"): Press => {
    return async (s) => (await plainSize(s, null), await size(s, answer, 6));
  };
  const fee = (s: Seeded) => {
    const items = [{ name: "Fee", qty: 1, unitPrice: 5 }];
    const dto: any = { replaceAll: false, items, ackSentRevert: true };
    return s.run(() => h.orders.updateOrderItems(s.order.id, dto, s.principal()));
  };
  it.each<[string, Press[], number, number, number]>([
    // [what, the presses, pieces left, tax, total]
    ["20 on the invoice page", [(s) => byInvoice(s, 20)], 20, 2, 72],
    ["20, then 24 again", [(s) => byInvoice(s, 20), (s) => byInvoice(s, 24)], 24, 2.4, 86.4],
    ["4.00 off the line", [(s) => byInvoice(s, 24, { discount: 4 })], 24, 2.4, 82.4],
    ["size 6, then 20", [(s) => plainSize(s, 6), (s) => byInvoice(s, 20)], 20, 2, 72],
    ["cleared, Pieces at 6, then 20", [again("piece"), (s) => byInvoice(s, 20)], 20, 2, 72],
    ["cleared, Boxes at 6, then 20", [again("box"), (s) => byInvoice(s, 20)], 20, 2, 72],
    ["20 on the order page", [(s) => onOrderPage(s, 20)], 20, 2, 72],
    ["the same after Pieces at 6", [again("piece"), (s) => onOrderPage(s, 20)], 20, 2, 72],
    ["the same after Boxes at 6", [again("box"), (s) => onOrderPage(s, 20)], 20, 2, 72],
    ["a fee of 5.00 on the order", [fee], 24, 2.4, 91.4],
  ])(
    "a levy of 0.10 a piece, billed as 24 pieces, then %s: the tax, the bill and the returns count pieces",
    async (_what, presses, left, tax, total) => {
      const got: unknown[] = [];
      for (const status of ["CONFIRMED", "DELIVERED"] as const) {
        const s = await seed();
        const levy = { name: "Levy", taxType: "EXCISE_PER_UNIT", rate: 0.1 };
        const { id } = await db.trackedCategory.create({ data: { ...levy, tenantId: s.tenantId } });
        const data = { trackedCategoryId: id };
        await db.product.update({ where: { id: s.productId }, data });
        await db.orderItem.update({ where: { id: s.item.id }, data });
        await size(s, "piece");
        await bill(s);
        h.switchOn.add(s.tenantId);
        if (status === "DELIVERED") await deliver(s);
        for (const press of presses) await press(s);
        const line = (await billed(s)).find((r) => r.productId);
        const { total } = await db.invoice.findUniqueOrThrow({ where: { id: line.invoiceId } });
        const bill1 = [Number(line.qty), line.unitsPerBox, Number(line.categoryTaxAmount)];
        got.push([...bill1, Number(total)]);
      }
      expect(got).toEqual([
        [left, 1, tax, total],
        [left, 1, tax, total],
      ]);
    },
    90_000,
  );

  const to = (status: string): Press => {
    return (s) =>
      s.run(() =>
        h.orders.changeStatus(s.order.id, { status, reason: "typo" } as any, s.principal()),
      );
  };
  const at340: Press = (s) => byOrder(s, { qty: 24, unitPrice: 3.4 });
  const retype: Press = (s) => onOrderPage(s, 20);
  const employee: Press = async (s) => void (s.as.role = "OPERATOR");
  const driven: Press = async ({ tenantId, order, item, productId }) => {
    const name = `driver-${RUN}-${++numbers}`;
    const login = { email: `${name}@example.invalid`, username: name, role: "DRIVER", tenantId };
    const { id: userId } = await db.user.create({ data: login });
    const driver = await db.driver.create({ data: { userId, tenantId, contactName: "T" } });
    const row = { type: "DELIVERED", quantityDelivered: 24, driverId: driver.id, tenantId };
    await db.deliveryMutation.create({
      data: { ...row, orderId: order.id, orderItemId: item.id, productId },
    });
  };
  /** 10 more pieces of the same product, on the order from before the size rows. */
  const older: Press = async (s) => {
    const createdAt = new Date(Date.now() - 7_200_000);
    await s.addLine({ qty: 10, unitPrice: 3.5, subtotal: 35, deliveredQty: 10, createdAt });
    await h.bookSale(s.tenantId, s.order.id, [{ productId: s.productId, qty: 10 }]);
  };
  const mixed: Press = async (s) => {
    SIZES_MARKED_SINCE.setTime(Date.now() - 3_600_000);
    await onOrderPage(s, 20).finally(() => SIZES_MARKED_SINCE.setTime(0));
  };
  /** The line becomes a bare 2 of another product, whose size of 12 came after the line. */
  const swapped: Press = async (s) => {
    const goods = { name: "Acme gadget", unit: "ea", pricePerUnit: 3.5, currentStock: 500 };
    const { id } = await db.product.create({ data: { ...goods, tenantId: s.tenantId } });
    await size({ ...s, productId: id }, "piece", 12);
    await byOrder(s, { substituteProductId: id, qty: 2 });
  };
  const lowered = [
    [20, 70, 476, 24],
    [20, 70, 476, 24],
    [18, 63, 476, 24],
  ];
  it.each<[string, string, Press[], number[][], Press?]>([
    // [what, the order's status, the presses, after each: pieces, total, stock on hand, pieces the order took, what came first]
    [
      "an employee: 20, 20, 18",
      "DELIVERED",
      [retype, retype, (s) => onOrderPage(s, 18)],
      lowered,
      employee,
    ],
    [
      "a driver delivered it: 20, 20, 18",
      "DELIVERED",
      [retype, retype, (s) => onOrderPage(s, 18)],
      lowered,
      driven,
    ],
    [
      "beside 10 from before the size rows: 20, 20",
      "DELIVERED",
      [mixed, mixed],
      [
        [20, 105, 466, 34],
        [20, 105, 466, 34],
      ],
      older,
    ],
    [
      "a draft changed to 4 at 21.00, placed",
      "DRAFT",
      [(s) => byOrder(s, { qty: 4, unitPrice: 21 }), to("PENDING")],
      [
        [4, 84, 500, 0],
        [4, 84, 476, 24],
      ],
    ],
    ["swapped for a bare 2 of another product", "CONFIRMED", [swapped], [[2, 7, 476, 24]]],
    [
      "20, 20 again, 18, 24, 30",
      "DELIVERED",
      [20, 20, 18, 24, 30].map(
        (n): Press =>
          (s) =>
            onOrderPage(s, n),
      ),
      [
        [20, 70, 480, 20],
        [20, 70, 480, 20],
        [18, 63, 482, 18],
        [24, 84, 476, 24],
        [30, 105, 470, 30],
      ],
    ],
    [
      "20, then cancelled",
      "CONFIRMED",
      [retype, to("CANCELLED")],
      [
        [20, 70, 480, 20],
        [20, 70, 500, 0],
      ],
    ],
    [
      "a draft placed, 3.40, cancelled",
      "DRAFT",
      [to("PENDING"), at340, to("CANCELLED")],
      [
        [24, 84, 476, 24],
        [24, 81.6, 476, 24],
        [24, 81.6, 500, 0],
      ],
    ],
    [
      "3.40, then 20 boxes, cancelled: the order says 120 pieces, and all of them come back",
      "CONFIRMED",
      [at340, retype, to("CANCELLED")],
      [
        [24, 81.6, 476, 24],
        [120, 68, 380, 120],
        [120, 68, 500, 0],
      ],
    ],
    [
      "guard, as live: delivered, 3.40, then 20 boxes",
      "DELIVERED",
      [at340, retype],
      [
        [24, 81.6, 476, 24],
        [120, 68, 476, 24],
      ],
    ],
  ])(
    "the order page after Pieces at 6, %s (%s): saved, and the stock",
    async (...row) => {
      const [, status, presses, right, first] = row;
      const s = await seed({}, status === "DRAFT" ? 0 : 24);
      if (first) await first(s);
      if (status !== "DRAFT") await bill(s);
      await size(s, "piece", 6);
      if (status === "DELIVERED") {
        await deliver(s);
        await db.orderItem.update({ where: { id: s.item.id }, data: { deliveredQty: 24 } });
      } else await db.order.update({ where: { id: s.order.id }, data: { status } });
      const got: number[][] = [];
      for (const press of presses) {
        await press(s);
        const line = await db.orderItem.findUniqueOrThrow({ where: { id: s.item.id } });
        const order = await db.order.findUniqueOrThrow({ where: { id: s.order.id } });
        const product = await db.product.findUniqueOrThrow({ where: { id: line.productId } });
        const { _sum } = await db.stockMovement.aggregate({
          where: { reference: `ORDER:${s.order.id}`, type: "SALE" },
          _sum: { quantity: true },
        });
        got.push(
          [line.qty, order.total, product.currentStock, 0 - Number(_sum.quantity)].map(Number),
        );
      }
      expect(got).toEqual(right);
    },
    90_000,
  );

  /** W-4052: the shop cart and staff's Merge, into the waiting order. */
  const doors = (s: Seeded) => {
    const deps: any[] = Array.from({ length: 19 }, () => ({}));
    deps[7] = h.orders;
    deps[16] = h.prisma;
    const shop = new (BuyerController as any)(...deps);
    const office = new (OrdersController as any)(h.orders, {}, {}, {}, {});
    const { sub: userId } = s.principal("CUSTOMER");
    const ctx = { tenantId: s.tenantId, customerId: s.customerId, userId, role: "CUSTOMER" };
    const items = (add: object) => [{ productId: s.productId, ...add }];
    return {
      cart: (add: object) => s.run(() => shop.createOrder({ items: items(add) }, ctx)),
      merge: (add: object) =>
        s.run(() =>
          office.create(
            { customerId: s.customerId, items: items(add), mergeChoice: "merge" },
            s.principal(),
          ),
        ),
    };
  };
  /** The order's lines, its total, the stock on hand; then the lines of its draft and the draft's total. */
  const waiting = async (s: Seeded) => {
    const say = (l: any) =>
      `${Number(l.qty)}${l.boxes == null ? "" : ` = ${l.boxes}+${l.pieces}/${l.unitsPerBox}`}` +
      ` @${Number(l.unitPrice)}${l.promoFreeUnits ? ` free ${l.promoFreeUnits}` : ""}`;
    const rows = await db.orderItem.findMany({
      where: { orderId: s.order.id, status: { not: "CANCELLED" } },
      orderBy: [{ position: "asc" }, { createdAt: "asc" }],
    });
    const order = await db.order.findUniqueOrThrow({ where: { id: s.order.id } });
    const product = await db.product.findUniqueOrThrow({ where: { id: s.productId } });
    const draft = await db.invoice.findFirstOrThrow({ where: { orderId: s.order.id } });
    return [
      rows.map(say).join(", "),
      Number(order.total),
      Number(product.currentStock),
      (await billed(s)).map(say).join(", "),
      Number(draft.total),
    ];
  };
  /** 24 loose pieces wait, with a draft, then the first size of 4. */
  const waits = async (answer: Answer | null = "one piece", change: Change = {}, left = 24) => {
    const s = await seed(change, left);
    await bill(s);
    if (answer) await size(s, answer);
    await db.order.update({ where: { id: s.order.id }, data: { status: "PENDING" } });
    return s;
  };
  /** The customer's order page saved as it stands. */
  const resave = async (s: Seeded) => {
    const lines = await db.orderItem.findMany({ where: { orderId: s.order.id } });
    const items = lines.map((l: any) => ({
      ...{ orderItemId: l.id, productId: l.productId, qty: Number(l.qty) },
    }));
    const dto: any = { items, namesLines: true };
    const as = s.principal("CUSTOMER");
    await s.run(() => h.orders.updateOrderItems(s.order.id, dto, as, { buyerLineIds: true }));
  };
  const list = (s: Seeded, data: object) => db.product.update({ where: { id: s.productId }, data });
  const today = async (boxPrice: number, change: Change = {}, left = 24) => {
    const s = await waits("one piece", change, left);
    await list(s, { pricePerUnit: boxPrice });
    return s;
  };
  const agreed = (unitPrice: number, priceType: string) => ({
    line: {
      ...{ unitPrice, priceType, subtotal: 24 * unitPrice, originalPrice: 3.5 },
      overrideReason: "agreed",
    },
  });
  const levied = async () => {
    const s = await waits();
    const levy = { name: "Levy", taxType: "EXCISE_PER_UNIT", rate: 0.1, priceIncludesTax: false };
    const { id } = await db.trackedCategory.create({ data: { ...levy, tenantId: s.tenantId } });
    const data = { trackedCategoryId: id };
    await list(s, data);
    const own = { categoryTaxType: "EXCISE_PER_UNIT", categoryTaxRate: 0.1 };
    await db.orderItem.updateMany({
      where: { orderId: s.order.id },
      data: { ...data, ...own, categoryPriceIncludesTax: false },
    });
    return s;
  };
  const sizedAgain = async (unitsPerBox: number | null, pricePerUnit: number) => {
    const s = await waits();
    await plainSize(s, unitsPerBox);
    await list(s, { pricePerUnit });
    return s;
  };
  /** A line counted in boxes: the product had its size of 4 when it was ordered. */
  const boxLine = (line: object, left: number) => {
    const product = { unitsPerBox: 4, pricePerUnit: 14 };
    return waits(null, { line: { unitPrice: 14, ...line }, product }, left);
  };
  const withBoxLine = async () => {
    const s = await waits();
    const box = { boxes: 1, pieces: 0, unitsPerBox: 4, unitPrice: 14, subtotal: 14 };
    await s.addLine({ qty: 4, ...box, position: 1 });
    await h.bookSale(s.tenantId, s.order.id, [{ productId: s.productId, qty: 4 }]);
    return s;
  };
  const another = async (s: Seeded) => {
    const goods = { name: "Acme other", unit: "ea", pricePerUnit: 5, currentStock: 500 };
    const { id } = await db.product.create({ data: { ...goods, tenantId: s.tenantId } });
    return { productId: id, qty: 1 };
  };
  const BOX = { qty: 4, boxes: 1, pieces: 0 };
  const low = agreed(3.4, "DISCOUNTED");
  const high = agreed(3.6, "MANUAL");
  const free = { line: { promoFreeUnits: 2, subtotal: 77, priceType: "PROMO" } };
  const half = { line: { qty: 24.5, subtotal: 85.75 } };
  const QUARTER = [{ id: "pr", type: "PERCENT", value: 25, minQty: null, scope: "ALL" }];
  const FROM_25 = [{ id: "pr", type: "QTY_BREAK", value: 20, minQty: 25, scope: "ALL" }];
  const DEAL = [{ id: "pr", type: "BUY_N_GET_M", value: 1, minQty: 1, scope: "ALL" }];
  /** The same start, and a credit memo on its draft. */
  const credited = (start: () => Promise<Seeded>, amount: number, lump: boolean) => async () => {
    const s = await start();
    await creditOne(s, amount, lump);
    return s;
  };
  type Door = "cart" | "merge";
  type JoinRow = [
    what: string,
    start: () => Promise<Seeded>,
    add: object | typeof another,
    right: [lines: string, total: number, stock: number],
    more?: { promos?: any[]; only?: Door },
  ];
  const rows: JoinRow[] = [
    ["a box", waits, BOX, ["28 @3.5", 98, 472]],
    ["3 pieces", waits, { qty: 3, boxes: 0, pieces: 3 }, ["27 @3.5", 94.5, 473]],
    ["a box and 3 pieces", waits, { qty: 7, boxes: 1, pieces: 3 }, ["31 @3.5", 108.5, 469]],
    ["a bare 1", waits, { qty: 1 }, ["25 @3.5", 87.5, 475]],
    ["another product", waits, another, ["24 @3.5, 1 @5", 89, 476]],
    ["a box, 12.00 today", () => today(12), BOX, ["28 = 7+0/4 @12", 84, 472]],
    ["a box, 16.00 today", () => today(16), BOX, ["28 @3.5", 98, 472]],
    [
      "a box, 25 % off for customers",
      waits,
      BOX,
      ["28 = 7+0/4 @10.5", 73.5, 472],
      { promos: QUARTER, only: "cart" },
    ],
    [
      "a box, 25 % off for customers",
      waits,
      BOX,
      ["28 @3.5", 98, 472],
      { promos: QUARTER, only: "merge" },
    ],
    [
      "a box typed at 13.50",
      waits,
      { ...BOX, unitPrice: 13.5 },
      ["28 = 7+0/4 @13.5", 94.5, 472],
      { only: "merge" },
    ],
    ["a box, 3.40 agreed", () => waits("one piece", low), BOX, ["28 @3.4", 95.2, 472]],
    [
      "a box, 3.40 agreed, 12.00 today",
      () => today(12, low),
      BOX,
      ["28 @3.4", 95.2, 472],
      { only: "cart" },
    ],
    [
      "a box, 3.40 agreed, 12.00 today",
      () => today(12, low),
      BOX,
      ["28 = 7+0/4 @12", 84, 472],
      { only: "merge" },
    ],
    ["a box, 3.60 typed", () => waits("one piece", high), BOX, ["28 @3.6", 100.8, 472]],
    ["a box, 2 free", () => waits("one piece", free), BOX, ["28 @3.5 free 2", 91, 472]],
    ["a box, 0.10 tax a piece", levied, BOX, ["28 @3.5", 100.8, 472]],
    ["a box on 24.5", () => waits("one piece", half, 24.5), BOX, ["28.5 @3.5", 99.75, 471.5]],
    ["a box on 24.5, 12.00 today", () => today(12, half, 24.5), BOX, ["7.125 @12", 85.5, 471.5]],
    [
      "another product beside 24.5",
      () => waits("one piece", half, 24.5),
      another,
      ["24.5 @3.5, 1 @5", 90.75, 475.5],
    ],
    [
      "a box typed at 13.50 on 24.5",
      () => waits("one piece", half, 24.5),
      { ...BOX, unitPrice: 13.5 },
      ["7.125 @13.5", 96.19, 471.5],
      { only: "merge" },
    ],
    [
      "a box typed at 13.50 on 1.5",
      () => waits("one piece", { line: { qty: 1.5, subtotal: 5.25 } }, 1.5),
      { ...BOX, unitPrice: 13.5 },
      ["1.375 @13.5", 18.56, 494.5],
      { only: "merge" },
    ],
    [
      "a box of 6 by now",
      () => sizedAgain(6, 21),
      { qty: 6, boxes: 1, pieces: 0 },
      ["30 @3.5", 105, 470],
    ],
    ["a bare 1, no size by now", () => sizedAgain(null, 3.5), { qty: 1 }, ["25 @3.5", 87.5, 475]],
    ["as live: a box, answered Boxes", () => waits("box"), BOX, ["100 = 25+0/4 @3.5", 87.5, 1900]],
    // a cheaper box would bring the line below its credit memo: the old price stays, never a refusal
    ["a box, 11.00 today", () => today(11), BOX, ["28 = 7+0/4 @11", 77, 472]],
    [
      "a box, 11.00 today, a memo of 5.00",
      credited(() => today(11), 5, true),
      BOX,
      ["28 @3.5", 98, 472],
    ],
    [
      "a box, 11.00 today, 82.00 credited on the line",
      credited(() => today(11), 82, false),
      BOX,
      ["28 @3.5", 98, 472],
    ],
    [
      "a box, 20 % off from 25 pieces, a memo of 5.00",
      credited(waits, 5, true),
      BOX,
      ["28 @3.5", 98, 472],
      { promos: FROM_25, only: "cart" },
    ],
    [
      "a box, 2 free, buy 1 get 1 by now, a memo of 5.00",
      credited(() => waits("one piece", free), 5, true),
      BOX,
      ["28 @3.5 free 2", 91, 472],
      { promos: DEAL, only: "cart" },
    ],
    [
      "a box on 24.5, 11.00 today, a memo of 5.00",
      credited(() => today(11, half, 24.5), 5, true),
      BOX,
      ["28.5 @3.5", 99.75, 471.5],
    ],
    [
      "as live: a box on a count of 2 boxes",
      () => boxLine({ qty: 2, subtotal: 28 }, 8),
      BOX,
      ["12 = 3+0/4 @14", 42, 488],
    ],
    [
      "as live: a box on 2 boxes and 1 piece",
      () => boxLine({ qty: 9, boxes: 2, pieces: 1, unitsPerBox: 4, subtotal: 31.5 }, 9),
      BOX,
      ["13 = 3+1/4 @14", 45.5, 487],
    ],
  ];
  const cases = rows.flatMap(([what, start, add, right, more]) =>
    (["cart", "merge"] as const)
      .filter((door) => door === (more?.only ?? door))
      .map((door) => ({ what, door, start, add, right, promos: more?.promos ?? [] })),
  );
  it.each(cases)(
    "W-4052: 24 pieces at 3.50 wait, then by $door: $what",
    async ({ door, start, add, right, promos }) => {
      const s = await start();
      const service = h.orders.promotionsService;
      h.orders.promotionsService = {
        activeForCatalog: async () => promos,
        everRan: async () => promos,
      };
      try {
        await doors(s)[door](typeof add === "function" ? await add(s) : add);
        const saved = await waiting(s);
        expect(saved).toEqual([...right, right[0], right[1]]);
        await resave(s);
        expect(await waiting(s)).toEqual(saved);
      } finally {
        h.orders.promotionsService = service;
      }
    },
    90_000,
  );

  /** The order is on the driver's run: what the customer asks for at the stop, approved by the office. */
  const atStop = async (s: Seeded, add: object) => {
    const T = { tenantId: s.tenantId };
    const route = await db.route.create({ data: { ...T, name: "r" } });
    const on = { ...T, routeId: route.id, stopNumber: 1 };
    const stop = await db.routeStop.create({ data: { ...on, customerId: s.customerId } });
    const run = { ...T, routeId: route.id, scheduledDate: new Date(), status: "IN_PROGRESS" };
    const { id: routeRunId } = await db.routeRun.create({ data: run });
    const { id: routeRunStopId } = await db.routeRunStop.create({
      data: { ...T, routeRunId, routeStopId: stop.id, stopNumber: 1, status: "PENDING" },
    });
    const { id: orderId } = s.order;
    await db.order.update({ where: { id: orderId }, data: { routeRunId, routeRunStopId } });
    const asked = { requestedById: s.principal("CUSTOMER").sub, requestedByRole: "CUSTOMER" };
    const { productId } = s;
    const { id } = await db.changeRequest.create({
      data: {
        ...{ ...T, ...asked, orderId, routeRunStopId, type: "ADD_ITEM", productId },
        payload: { productId, ...add },
      },
    });
    await s.run(() => h.orders.approveChangeRequestAtStop(id, s.principal(), null));
  };
  /** The order saved by the office as it stands. */
  const officeSave = async (s: Seeded) => {
    const lines = await db.orderItem.findMany({ where: { orderId: s.order.id } });
    const items = lines.map((l: any) => ({ id: l.id, qty: Number(l.qty) }));
    const dto: any = { replaceAll: false, items, ackSentRevert: true };
    await s.run(() => h.orders.updateOrderItems(s.order.id, dto, s.principal()));
  };
  const carted = async () => {
    const s = await waits();
    await doors(s).cart(BOX);
    return s;
  };
  const TWO = { qty: 2, boxes: 0, pieces: 2 };
  it.each<[string, () => Promise<Seeded>, object, [string, number, number]]>([
    ["a box by cart, 2 loose pieces", carted, TWO, ["30 @3.5", 105, 470]],
    ["a box by cart, a box", carted, BOX, ["32 @3.5", 112, 468]],
    ["a box by cart, a bare 1", carted, { qty: 1 }, ["32 @3.5", 112, 468]],
    ["2 loose pieces", waits, TWO, ["26 @3.5", 91, 474]],
    ["a box", waits, BOX, ["28 @3.5", 98, 472]],
    ["a bare 1", waits, { qty: 1 }, ["28 @3.5", 98, 472]],
    [
      "as live: a box on a count of 2 boxes",
      () => boxLine({ qty: 2, subtotal: 28 }, 8),
      BOX,
      ["3 @14", 42, 488],
    ],
  ])(
    "W-4052: 24 pieces at 3.50 wait, then at the stop: %s",
    async (_what, start, add, right) => {
      const s = await start();
      await atStop(s, add);
      const saved = await waiting(s);
      expect(saved).toEqual([...right, right[0], right[1]]);
      const sizes = await db.orderItem.findMany({ where: { orderId: s.order.id } });
      expect(sizes.map((l: any) => l.unitsPerBox)).toEqual([null]);
      await officeSave(s);
      expect(await waiting(s)).toEqual(saved);
    },
    90_000,
  );

  /** Another waiting order of this customer, then RouteFlow's own join or the office's; the order saved `last` stays. */
  const joined = async (s: Seeded, line: any, pieces: number, last: string, door: string) => {
    const { tenantId, customerId, productId } = s;
    const { subtotal } = line;
    const order = { tenantId, customerId, status: "PENDING", subtotal, total: subtotal };
    const lineItems = { create: [{ tenantId, productId, status: "PENDING", ...line }] };
    const { id } = await db.order.create({ data: { ...order, lineItems } });
    await h.bookSale(tenantId, id, [{ productId, qty: pieces }]);
    const stays = last === "this" ? s.order.id : id;
    await db.order.update({ where: { id: stays }, data: { updatedAt: new Date() } });
    await db.invoice.deleteMany({ where: { tenantId } });
    await db.orderItem.updateMany({ where: { tenantId }, data: { invoicedQty: 0 } });
    await s.run(() =>
      door === "office"
        ? h.orders.forceConsolidateCustomer(customerId)
        : h.orders.mergeAllPendingForCustomer(customerId, { buyerInitiated: true }),
    );
    const left = await db.order.findMany({ where: { tenantId, status: "PENDING" } });
    expect(left.map((o: any) => o.id)).toEqual([stays]);
    s.order.id = stays;
    await bill(s);
  };
  const ONE_BOX = { qty: 4, boxes: 1, pieces: 0, unitsPerBox: 4, unitPrice: 14, subtotal: 14 };
  const COUNT = { qty: 1, unitPrice: 14, subtotal: 14 };
  const PIECES = { qty: 24, unitPrice: 3.5, subtotal: 84, createdAt: MINUTE_AGO() };
  const TENTH = [{ id: "pr", type: "BUY_N_GET_M", value: 1, minQty: 10, scope: "ALL" }];
  type Join = [
    what: string,
    start: () => Promise<Seeded>,
    line: object,
    pieces: number,
    right: [mine: string, other: string | null, total: number, stock: number],
    promos?: any[],
  ];
  const joins: Join[] = [
    ["a box by cart, 1 box", carted, ONE_BOX, 4, ["28 @3.5", "4 = 1+0/4 @14", 112, 468]],
    ["a box by cart, a count of 1 box", carted, COUNT, 4, ["28 @3.5", "1 @14", 112, 468]],
    [
      "a box by cart, 1 box, a deal",
      carted,
      ONE_BOX,
      4,
      ["28 @3.5", "4 = 1+0/4 @14", 112, 468],
      TENTH,
    ],
    ["1 box", waits, ONE_BOX, 4, ["24 @3.5", "4 = 1+0/4 @14", 98, 472]],
    ["24 more pieces", waits, PIECES, 24, ["48 @3.5", null, 168, 452]],
  ];
  it.each(
    joins.flatMap(([what, start, line, pieces, right, promos = []]) =>
      ["this", "other"].flatMap((last) =>
        ["RouteFlow", "office"].map((door) => ({
          ...{ what, start, line, pieces, right, promos, last, door },
        })),
      ),
    ),
  )(
    "W-4052: 24 pieces at 3.50 wait, joined by $door with another order, $last saved last: $what",
    async ({ start, line, pieces, right, promos, last, door }) => {
      const s = await start();
      const service = h.orders.promotionsService;
      h.orders.promotionsService = {
        activeForCatalog: async () => promos,
        everRan: async () => promos,
      };
      try {
        await joined(s, line, pieces, last, door);
        const [mine, other, total, stock] = right;
        const rows = (last === "this" ? [mine, other] : [other, mine]).filter(Boolean).join(", ");
        const saved = await waiting(s);
        expect(saved).toEqual([rows, total, stock, rows, total]);
        await resave(s);
        expect(await waiting(s)).toEqual(saved);
      } finally {
        h.orders.promotionsService = service;
      }
    },
    90_000,
  );

  it.each(["cart", "merge"] as const)(
    "W-4052: a box by %s beside a box line leaves the pieces alone, and so does the customer's order page",
    async (door) => {
      const s = await withBoxLine();
      await doors(s)[door](BOX);
      const right = "8 = 2+0/4 @14, 24 @3.5";
      expect(await waiting(s)).toEqual([right, 112, 468, right, 112]);
      await resave(s);
      expect(await waiting(s)).toEqual([right, 112, 468, right, 112]);
      const other = await withBoxLine(); // W-4070: without the cart before it
      await resave(other);
      expect((await waiting(other)).slice(0, 3)).toEqual(["4 = 1+0/4 @14, 24 @3.5", 98, 472]);
    },
    90_000,
  );
});
