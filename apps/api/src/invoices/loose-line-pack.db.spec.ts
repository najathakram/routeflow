/**
 * W-3985, real Postgres, real Orders, Invoices, Returns and credit memo services: an order line of 24 loose pieces at 3.50
 * (84.00), a first box size of 4 typed afterwards, then the bill. The bill counts pieces, so a return gives 3.50 a piece and
 * 84.00 for all of it, never 0.88 and 21.00. The bill's own amount is the same either way.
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
import { EncryptionService } from "../common/encryption.service";
import { IdempotencyService } from "../common/idempotency.service";
import { describeDb } from "../common/testing/db-spec";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { toHeadroomLine } from "../credit-notes/line-credit-headroom";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { NumberingService } from "../import/numbering.service";
import { latestEditRevisionNumber } from "../orders/order-revisions";
import { PrismaService } from "../prisma/prisma.service";
import { applyPackIntroduction, recordKeptPack } from "../products/pack-intro-apply";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { InlineReturnsQuoteService } from "../returns/inline-returns-quote.service";
import { InlineReturnsService } from "../returns/inline-returns.service";
import { ReturnsService } from "../returns/returns.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { SystemConfigService } from "../system-config/system-config.service";
import {
  buildInvoiceLedHarness,
  deleteTestTenants,
} from "./correction/testing/invoice-led-db-harness";
import { UpdateFromOrderService } from "./update-from-order";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const MINUTE_AGO = () => new Date(Date.now() - 60_000);
type Answer = "box" | "piece" | "kept";
type Change = { line?: object; product?: object };

describeDb("W-3985: pieces ordered before the box size are billed in pieces", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  let db: any;
  let quotes: InlineReturnsQuoteService;
  let inline: any;
  let seq = 0;
  let numbers = 0;
  const created: string[] = [];

  beforeAll(async () => {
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
  }, 120_000);
  afterAll(async () => {
    if (h) await deleteTestTenants(h.prisma, created);
    await h?.prisma.$disconnect();
  }, 120_000);

  /** A confirmed order of 24 loose pieces at 3.50, made a minute ago; `line` and `product` change it. */
  async function seed({ line = {}, product = {} }: Change = {}) {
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
    await h.bookSale(tenantId, order.id, [{ productId, qty: 24 }]);
    const principal = (role = "TENANT_ADMIN"): any => ({
      ...{ sub: role === "CUSTOMER" ? buyer.id : staff.id, username: "a", role, status: "ACTIVE" },
      ...{ forcePasswordChange: false, tenantId, tenantSlug: slug },
    });
    const run = <T>(fn: () => Promise<T>) => h.tenantCtx.run(tenantId, fn) as Promise<T>;
    return { tenantId, productId, customerId: customer.id, order, item, addLine, principal, run };
  }
  type Seeded = Awaited<ReturnType<typeof seed>>;

  /** The first box size, with its answer, as the product page ("box", "piece") or the other two doors ("kept") write it. */
  const size = (s: Seeded, reading: Answer, to = 4) =>
    s.run(() =>
      db.$transaction(async (tx: any) => {
        const first = { tenantId: s.tenantId, productId: s.productId, from: null, to };
        const data: any = { unitsPerBox: to };
        if (reading === "kept") await recordKeptPack(tx, first);
        else await applyPackIntroduction(tx, { ...first, reading, data, actorId: null });
        await tx.product.update({ where: { id: s.productId }, data });
      }),
    );
  /** A size written with no answer: cleared, or changed later. */
  const plainSize = (s: Seeded, unitsPerBox: number | null) =>
    db.product.update({ where: { id: s.productId }, data: { unitsPerBox } });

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

  /** The credit for `pieces`, asked at the counter. */
  const quote = async (s: Seeded, pieces: number) => {
    const dto: any = {
      customerId: s.customerId,
      items: [{ productId: s.productId, boxes: 0, pieces }],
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
  const byInvoice = async (s: Seeded, qty: number) => {
    const inv = await db.invoice.findFirstOrThrow({
      where: { orderId: s.order.id },
      include: { items: true },
    });
    const [{ id, productId, description, unitPrice }] = inv.items;
    const dto: any = {
      items: [{ id, productId, description, qty, unitPrice: Number(unitPrice) }],
      expectedUpdatedAt: inv.updatedAt.toISOString(),
      expectedOrderRevisionNumber: await latestEditRevisionNumber(db, s.order.id),
    };
    await s.run(() => h.invoicesService.update(inv.id, dto, s.principal()));
  };
  /** The order has another count than its draft, which then takes it. */
  const updateFromOrder = async (s: Seeded, qty: number) => {
    const subtotal = qty * 3.5;
    await db.orderItem.update({ where: { id: s.item.id }, data: { qty, subtotal } });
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
  /** A credit memo of one piece on the bill's one line. */
  const creditOne = async (s: Seeded) => {
    const [row] = await billed(s);
    await db.creditNote.create({
      data: {
        ...{
          tenantId: s.tenantId,
          customerId: s.customerId,
          invoiceId: row.invoiceId,
          amount: 3.5,
        },
        ...{ creditNoteNumber: `CM-W3985-${RUN}-${++numbers}`, status: "ISSUED", reason: "RETURN" },
        items: {
          create: [{ invoiceItemId: row.id, qty: 1, amount: 3.5, tenantId: s.tenantId }],
        },
      },
    });
  };

  it.each([
    ["1 the product page, Pieces", "piece", 1, [3.5, 84, 84]],
    ["2 the variants table", "kept", 1, [3.5, 84, 84]],
    ["3 Import's Finish setup", "kept", 1, [3.5, 84, 84]],
    ["10 guard: Boxes answered", "box", 4, [0.88, 21, 21]],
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

  it("row 22 guard: as row 7, with Boxes at 4, cleared, then Pieces at 6: both edits save, at today's size", async () => {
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

  it("row 16: Boxes at 4, the size cleared, then Pieces at 6: billed at 4", async () => {
    const s = await seed();
    await size(s, "box");
    await plainSize(s, null);
    await size(s, "piece", 6);
    await bill(s);
    expect(await lines(s)).toEqual([[24, 4, 84]]);
  }, 90_000);

  it("row 17: another business's answer on its own product is not read", async () => {
    const [s, other] = [await seed(), await seed()];
    await size(other, "piece");
    await plainSize(s, 4);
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
    const s = await seed({ line: { qty: 6, subtotal: 21 } });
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

  it("row 21: Boxes at 4, then at 6: today's size, as before. Pieces at 12 after them: 4 times 6", async () => {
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
      [24, 24, 84],
    ]);
  }, 90_000);
});
