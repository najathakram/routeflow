/**
 * W-2860, W-2856, real Postgres: a "deliver later" sale of a business that works from invoices took its goods out of stock
 * when it was saved. Mark delivered, Discard draft and Void on its invoice move stock and customer credit exactly once.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-w2860-<run>-<n>` tenants approved by `assertTestTenant`;
 * `afterAll` deletes exactly the tenants this run created.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { calendarDateFromIso, startOfCalendarDay } from "../common/calendar-date";
import { describeDb } from "../common/testing/db-spec";
import { buildInvoiceLedHarness } from "../invoices/correction/testing/invoice-led-db-harness";
import { CustomerOrderSuggestionsService } from "../customers/customer-order-suggestions.service";
import { InvoiceSaleVoider } from "../invoices/correction/void-sale";
import { InvoiceIssueSaleController } from "./invoice-issue-sale.controller";
import { latestEditRevisionNumber } from "./order-revisions";
import { OrdersController } from "./orders.controller";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const DAY_MS = 86_400_000;
const inDays = (n: number) => new Date(Date.now() + n * DAY_MS).toISOString().slice(0, 10);
const MARK = "order.invoice-first-draft";
let tenantSeq = 0;

type Doc = { id: string; orderId: string };

describeDb("W-2860: a deliver-later invoice is finished or cancelled on the invoice", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  let policy: "block" | null = null;
  const createdTenantIds: string[] = [];

  async function cleanupTenant(tenantId: string): Promise<void> {
    const w = { where: { tenantId } };
    await h.prisma.tenantFeatureConfig.deleteMany(w);
    await h.prisma.tenantConfig.deleteMany(w);
    await h.prisma.invoicePayment.deleteMany(w);
    await h.prisma.orderCreditNote.deleteMany({ where: { order: { tenantId } } });
    await h.prisma.creditNoteItem.deleteMany(w);
    await h.prisma.creditNote.deleteMany(w);
    await h.prisma.auditLog.deleteMany(w);
    await h.prisma.stockMovement.deleteMany(w);
    await h.prisma.deliveryMutation.deleteMany(w);
    await h.prisma.invoiceItem.deleteMany(w);
    await h.prisma.invoice.deleteMany(w);
    await h.prisma.orderRevision.deleteMany(w);
    await h.prisma.orderItem.deleteMany(w);
    await h.prisma.order.deleteMany(w);
    await h.prisma.routeRunStop.deleteMany(w);
    await h.prisma.routeRun.deleteMany(w);
    await h.prisma.routeStop.deleteMany(w);
    await h.prisma.route.deleteMany(w);
    await h.prisma.customer.deleteMany(w);
    await h.prisma.product.deleteMany(w);
    await h.prisma.user.deleteMany(w);
    await h.prisma.tenant.delete({ where: { id: tenantId } });
  }

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    const noop: any = new Proxy(
      {},
      { get: (_t, p) => (p === "then" ? undefined : async () => undefined) },
    );
    // The credit money is under test, so both services get the real one (the harness stubs it).
    const creditNotes = new CreditNotesService(h.prisma, noop, noop, noop, noop);
    const systemConfig = {
      get: async (key: string) => (key === "settings.taxRate" ? "10" : null),
      getAll: async () => ({}),
    };
    Object.assign(h.orders, {
      ledger: noop,
      commissionEngine: noop,
      creditNotes,
      systemConfig,
      policies: { resolve: async () => policy },
    });
    Object.assign(h.invoicesService, { creditNotes, featureConfig: h.orders.featureConfig });
    // as OrdersModule does at boot
    new InvoiceSaleVoider(
      h.prisma,
      h.invoicesService,
      h.orders,
      h.orders.featureConfig as never,
    ).onModuleInit();
  }, 120_000);

  afterEach(() => {
    policy = null;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    for (const tenantId of createdTenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await cleanupTenant(tenantId).catch(() => undefined);
    }
    await h?.prisma.$disconnect();
  }, 120_000);

  async function seed({ led = true } = {}) {
    const { prisma } = h;
    tenantSeq += 1;
    const slug = assertTestTenant(`qa-w2860-${RUN}-${tenantSeq}`, "deliver-later-sale.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `w2860 ${slug}` } })).id;
    createdTenantIds.push(tenantId);
    if (led) {
      h.switchOn.add(tenantId);
      await prisma.tenantFeatureConfig.create({
        data: { tenantId, featureKey: "invoice_edit_moves_stock", mode: "on", reason: "test" },
      } as never);
    }
    const mk = async (tag: string, role: string) =>
      (
        await prisma.user.create({
          data: {
            email: `${tag}-${slug}@example.invalid`,
            username: `${tag}-${slug}`,
            role: role as never,
            tenantId,
          },
        })
      ).id;
    const user = {
      sub: await mk("a", "TENANT_ADMIN"),
      username: "admin",
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    } as JwtPayload;
    const customer = await prisma.customer.create({
      data: {
        userId: await mk("c", "CUSTOMER"),
        businessName: "Acme Retail",
        contactName: "Tester",
        creditLimit: "20.00",
        tenantId,
      },
    });
    const product = (tag: string, pricePerUnit: number, unitsPerBox?: number) =>
      prisma.product.create({
        data: {
          name: `${tag} ${slug}`,
          unit: "ea",
          pricePerUnit,
          currentStock: 100,
          unitsPerBox,
          tenantId,
        },
      });
    const boxed = await product("Boxed", 12, 6);
    const single = await product("Single", 5);
    const memo = await prisma.creditNote.create({
      data: {
        tenantId,
        customerId: customer.id,
        creditNoteNumber: `CN-W2860-${randomUUID().slice(0, 8)}`,
        amount: 10,
        amountUsed: 0,
        status: "ISSUED",
      },
    });
    const inTenant = <T>(fn: () => Promise<T>) => h.tenantCtx.run(tenantId, fn);
    const none = undefined as never;
    const sell = new OrdersController(h.orders, none, none, none, none);
    /** New invoice saved with "No, deliver later", as the web sends it. */
    const save = async (more: object = {}): Promise<Doc> => {
      const dto = {
        customerId: customer.id,
        items: [
          { productId: boxed.id, qty: 15, boxes: 2, pieces: 3 },
          { productId: single.id, qty: 4 },
        ],
        shippingFee: 5,
        appliedCreditNotes: [{ creditNoteId: memo.id, amount: 10 }],
        deliveredNow: false,
        deliveredOn: inDays(3),
        ...more,
      };
      const saved: any = await inTenant(async () =>
        sell.sell(dto as never, user, `w2860-${randomUUID()}`),
      );
      return { id: saved.id, orderId: saved.orderId };
    };
    const door = new InvoiceIssueSaleController(h.orders);
    const token = async (d: Doc) => ({
      expectedUpdatedAt: (
        await prisma.invoice.findUniqueOrThrow({ where: { id: d.id } })
      ).updatedAt.toISOString(),
      expectedOrderRevisionNumber: await latestEditRevisionNumber(prisma as any, d.orderId),
    });
    const markDelivered = async (d: Doc, shown?: object): Promise<any> => {
      const body = shown ?? (await token(d));
      return inTenant(() => door.issueSale(d.id, body as never, user));
    };
    const page = (id: string): Promise<any> => inTenant(() => h.invoicesService.findOne(id, user));
    const voidIt = (id: string) =>
      inTenant(() => h.invoicesService.voidInvoice(id, user, { reason: "test" } as never));
    /** Everything the two buttons may move. */
    const book = async (d: Doc) => {
      const invoice = await prisma.invoice.findUnique({ where: { id: d.id } });
      const order = await prisma.order.findUnique({ where: { id: d.orderId } });
      const credit = await prisma.creditNote.findUniqueOrThrow({ where: { id: memo.id } });
      const stock = async (id: string) =>
        Number((await prisma.product.findUniqueOrThrow({ where: { id } })).currentStock);
      return {
        order: order?.status ?? "gone",
        invoice: invoice?.status ?? "gone",
        total: invoice && Number(invoice.total),
        shelf: [await stock(boxed.id), await stock(single.id)],
        moves: await prisma.stockMovement.count({ where: { tenantId } }),
        creditUsed: Number(credit.amountUsed),
        creditHeld: await prisma.orderCreditNote.count({ where: { orderId: d.orderId } }),
        number: invoice?.invoiceNumber,
        creditRows: await prisma.invoicePayment.count({
          where: { invoiceId: d.id, method: "CREDIT_NOTE", status: { not: "VOID" } },
        }),
      };
    };
    const putOnRun = async (orderId: string) => {
      const route = await prisma.route.create({ data: { name: `W2860 ${slug}`, tenantId } });
      const routeStop = await prisma.routeStop.create({
        data: { routeId: route.id, stopNumber: 1, customerId: customer.id, tenantId },
      });
      const run = await prisma.routeRun.create({
        data: { routeId: route.id, scheduledDate: new Date(), tenantId },
      });
      const stop = await prisma.routeRunStop.create({
        data: {
          routeRunId: run.id,
          routeStopId: routeStop.id,
          stopNumber: 1,
          customerId: customer.id,
          tenantId,
        },
      });
      await prisma.order.update({
        where: { id: orderId },
        data: { routeRunId: run.id, routeRunStopId: stop.id },
      });
    };
    return { tenantId, user, inTenant, save, token, markDelivered, page, voidIt, book, putOnRun };
  }
  const refusal = (p: Promise<unknown>): Promise<any> =>
    p.then(
      () => "done",
      (e) => e.getResponse?.() ?? e,
    );
  const events = (tenantId: string, action: string) =>
    h.prisma.auditLog.count({ where: { tenantId, action } });
  const setOrder = (id: string, status: string) =>
    h.prisma.order.update({ where: { id }, data: { status: status as never } });

  // 2 boxes and 3 pieces at 12.00 a box = 30.00, 4 at 5.00 = 20.00, 10% tax 5.00, fee 5.00
  const SAVED = { order: "PENDING", invoice: "DRAFT", total: 60, shelf: [85, 96], moves: 2 };

  const SAVED_AGAIN = { order: "PENDING", invoice: "DRAFT", total: 60, shelf: [85, 96] };

  it("Mark delivered: DELIVERED and sent; stock moved once and the credit used once, also when pressed twice", async () => {
    const t = await seed();
    const d = await t.save();
    expect(await t.book(d)).toMatchObject(SAVED);
    expect(await events(t.tenantId, MARK)).toBe(1);
    expect((await t.page(d.id)).issueSaleOffered).toBe(true);

    const shown = await t.token(d);
    const presses = await Promise.allSettled([
      t.markDelivered(d, shown),
      t.markDelivered(d, shown),
    ]);
    expect(presses.map((p) => p.status)).toEqual(["fulfilled", "fulfilled"]);
    const after = {
      ...SAVED,
      order: "DELIVERED",
      invoice: "PARTIAL",
      creditUsed: 10,
      creditRows: 1,
    };
    expect(await t.book(d)).toMatchObject(after);
    await t.markDelivered(d);
    expect(await t.book(d)).toMatchObject(after);

    const lines = await h.prisma.orderItem.findMany({ where: { orderId: d.orderId } });
    expect(lines.map((l) => Number(l.deliveredQty)).sort()).toEqual([15, 4]);
    expect(
      (await h.prisma.invoice.findUniqueOrThrow({ where: { id: d.id } })).sentAt,
    ).not.toBeNull();
    expect((await t.page(d.id)).issueSaleOffered).toBe(false);
  }, 60_000);

  it("saved for a later date, marked delivered today: the delivery day is the business's today, where UTC is already tomorrow", async () => {
    // 7 pm on 22 December in Los Angeles; the picker's planned day is the 26th
    const now = new Date("2026-12-23T03:00:00Z");
    jest.useFakeTimers({
      now,
      doNotFake: [
        "hrtime",
        "nextTick",
        "performance",
        "queueMicrotask",
        "setImmediate",
        "clearImmediate",
        "setInterval",
        "clearInterval",
        "setTimeout",
        "clearTimeout",
      ],
    });
    const t = await seed();
    const zone = "America/Los_Angeles";
    await h.prisma.tenantConfig.create({ data: { tenantId: t.tenantId, timezone: zone } });
    const d = await t.save({ deliveredOn: "2026-12-26" });
    await t.markDelivered(d);
    const order = await h.prisma.order.findUniqueOrThrow({ where: { id: d.orderId } });
    const invoice = await h.prisma.invoice.findUniqueOrThrow({ where: { id: d.id } });
    expect({
      delivered: calendarDateFromIso(startOfCalendarDay(order.deliveredAt!, zone)),
      issued: calendarDateFromIso(invoice.issueDate!),
    }).toEqual({ delivered: "2026-12-22", issued: "2026-12-22" });
  }, 60_000);

  it("on a route stop: not offered, and the refusal names the stop; nothing is written", async () => {
    const t = await seed();
    const d = await t.save();
    await t.putOnRun(d.orderId);
    const before = await t.book(d);
    expect((await t.page(d.id)).issueSaleOffered).toBe(false);
    const says = { code: "ORDER_DELIVERED_ON_ROUTE_STOP" };
    expect(await refusal(t.markDelivered(d))).toMatchObject(says);
    // the driver has left: no longer a status this door finishes, and the answer is still the stop
    await setOrder(d.orderId, "OUT_FOR_DELIVERY");
    expect((await t.page(d.id)).issueSaleOffered).toBe(false);
    expect(await refusal(t.markDelivered(d))).toMatchObject(says);
    expect(await t.book(d)).toEqual({ ...before, order: "OUT_FOR_DELIVERY" });
  }, 60_000);

  it("over the credit limit: judged once at the order page's own site, with its answer (goods leaving are recorded, not refused)", async () => {
    const t = await seed();
    const d = await t.save(); // saving is create()'s own gate, off here
    policy = "block";
    expect(await refusal(t.markDelivered(d))).toBe("done");
    expect(await t.book(d)).toMatchObject({ order: "DELIVERED", invoice: "PARTIAL" });
    expect(await events(t.tenantId, "credit-limit.watch")).toBe(1);
  }, 60_000);

  it("a line changed on the draft first: stock follows the change once, and Mark delivered moves no more", async () => {
    const t = await seed();
    const d = await t.save();
    await h.prisma.tenantFeatureConfig.create({
      data: {
        tenantId: t.tenantId,
        featureKey: "invoice_edit_before_delivery",
        mode: "on",
        reason: "test",
      },
    } as never);
    await h.prisma.customer.updateMany({
      where: { tenantId: t.tenantId },
      data: { creditLimit: null }, // an edit has its own credit gate
    });
    const rows = await h.prisma.invoiceItem.findMany({
      where: { invoiceId: d.id },
      orderBy: { position: "asc" },
    });
    const items = rows.map((r) => ({
      id: r.id,
      ...(r.productId ? { productId: r.productId } : {}),
      description: r.description,
      qty: Number(r.qty) === 4 ? 6 : Number(r.qty),
      unitPrice: Number(r.unitPrice),
    }));
    const body = { ...(await t.token(d)), items };
    await t.inTenant(() => h.invoicesService.update(d.id, body as never, t.user));
    const edited = { shelf: [85, 94], total: 71 }; // two more at 5.00, plus 10% tax
    expect(await t.book(d)).toMatchObject({ ...edited, order: "PENDING", invoice: "DRAFT" });
    const { moves } = await t.book(d);
    await t.markDelivered(d);
    expect(await t.book(d)).toMatchObject({ ...edited, order: "DELIVERED", moves });
  }, 60_000);

  it("Discard draft: the order and the draft are gone, stock and credit are back", async () => {
    const t = await seed();
    const d = await t.save();
    await t.inTenant(() => h.orders.deleteOrder(d.orderId, t.user));
    expect(await t.book(d)).toMatchObject({
      order: "gone",
      invoice: "gone",
      shelf: [100, 100],
      creditUsed: 0,
      creditHeld: 0,
    });
  }, 60_000);

  it.each(["PENDING", "CONFIRMED"])(
    "Void of a %s deliver-later draft cancels the sale: goods and credit back, the invoice kept void with its number, once",
    async (status) => {
      const t = await seed();
      const d = await t.save();
      await setOrder(d.orderId, status);
      const before = await t.book(d);
      expect(before).toMatchObject({ shelf: [85, 96], creditHeld: 1 });
      expect(await t.page(d.id)).toMatchObject({ deliverLater: true, voidCancelsSale: true });
      const presses = await Promise.allSettled([t.voidIt(d.id), t.voidIt(d.id)]);
      expect(presses.map((p) => p.status)).toContain("fulfilled");
      const after = await t.book(d);
      expect(after).toMatchObject({
        order: "CANCELLED",
        invoice: "VOID",
        number: before.number,
        shelf: [100, 100],
        creditUsed: 0,
        creditHeld: 0,
      });
      await refusal(t.voidIt(d.id));
      expect(await t.book(d)).toEqual(after);
      expect(await events(t.tenantId, "invoice.voided")).toBe(1);
    },
    60_000,
  );

  it("after such a Void, Sell again reads the sale's lines and a new sale takes the goods out once", async () => {
    const t = await seed();
    const d = await t.save();
    await t.voidIt(d.id);
    const customerId = (await h.prisma.order.findUniqueOrThrow({ where: { id: d.orderId } }))
      .customerId;
    const again = new CustomerOrderSuggestionsService(h.prisma, {
      evaluate: async () => ({ blocked: [], warnings: [] }),
    } as never);
    const { order } = await t.inTenant(() => again.getSuggestions(customerId, d.orderId));
    expect(order!.lines.map((l) => [l.qty, l.boxes, l.pieces])).toEqual([
      [15, 2, 3],
      [4, null, null],
    ]);
    const items = order!.lines.map(({ productId, qty, boxes, pieces }) => ({
      productId,
      qty,
      ...(boxes != null ? { boxes, pieces } : {}),
    }));
    const next = await t.save({ items });
    expect(await t.book(next)).toMatchObject(SAVED_AGAIN);
  }, 60_000);

  it("Void that can't cancel the sale voids the draft alone, as today: out with a driver, or billed on two drafts", async () => {
    const out = await seed();
    const gone = await out.save();
    await setOrder(gone.orderId, "OUT_FOR_DELIVERY");
    const split = await seed();
    const half = await split.save();
    const first = await h.prisma.invoice.findUniqueOrThrow({ where: { id: half.id } });
    await h.prisma.invoice.create({
      data: {
        tenantId: split.tenantId,
        customerId: first.customerId,
        orderId: half.orderId,
        invoiceNumber: `${first.invoiceNumber}-B`,
        subtotal: 0,
        total: 0,
      } as never,
    });
    for (const [t, d, order] of [
      [out, gone, "OUT_FOR_DELIVERY"],
      [split, half, "PENDING"],
    ] as const) {
      expect((await t.page(d.id)).voidCancelsSale).toBe(false);
      expect(await refusal(t.voidIt(d.id))).toBe("done");
      expect(await t.book(d)).toMatchObject({ order, invoice: "VOID", shelf: [85, 96] });
    }
  }, 60_000);

  it("a sale that began as a saved draft finishes as before: over its limit, on a run, or resumed after a stop halfway", async () => {
    const kept = { asDraft: true, deliveredOn: undefined };
    const confirmed = await seed();
    const a = await confirmed.save(kept);
    await confirmed.inTenant(() =>
      h.orders.changeStatus(a.orderId, { status: "PENDING" } as never, confirmed.user),
    );
    await confirmed.putOnRun(a.orderId);
    const halted = await seed();
    const b = await halted.save(kept);
    const promote = h.orders.changeStatus.bind(h.orders);
    jest.spyOn(h.orders, "changeStatus").mockImplementationOnce(async (...args: any) => {
      await (promote as any)(...args);
      throw new Error("stopped halfway");
    });
    await expect(halted.markDelivered(b)).rejects.toThrow("stopped halfway");
    policy = "block";
    for (const [t, d] of [
      [confirmed, a],
      [halted, b],
    ] as const) {
      expect(await t.book(d)).toMatchObject({ order: "PENDING", shelf: [85, 96] });
      expect(await t.page(d.id)).toMatchObject({ issueSaleOffered: true, deliverLater: false });
      const judged = await events(t.tenantId, "credit-limit.watch");
      expect(await refusal(t.markDelivered(d))).toBe("done");
      expect(await t.book(d)).toMatchObject({ order: "DELIVERED", shelf: [85, 96] });
      expect(await events(t.tenantId, "credit-limit.watch")).toBe(judged);
    }
  }, 60_000);

  it("an order-led draft, and one saved before the mark existed, still void as today", async () => {
    const orderLed = await seed({ led: false });
    const plain = await orderLed.save();
    expect(await events(orderLed.tenantId, MARK)).toBe(0);
    const led = await seed();
    const old = await led.save();
    await h.prisma.auditLog.deleteMany({ where: { tenantId: led.tenantId, action: MARK } });
    for (const [t, d] of [
      [orderLed, plain],
      [led, old],
    ] as const) {
      const shown = await t.page(d.id);
      expect([shown.issueSaleOffered, shown.voidCancelsSale]).toEqual([false, false]);
      expect(await refusal(t.voidIt(d.id))).toBe("done");
      expect(await t.book(d)).toMatchObject({ order: "PENDING", invoice: "VOID", shelf: [85, 96] });
    }
  }, 60_000);

  it("only a sale really delivered later is marked: one the picker dates today or earlier is not", async () => {
    const t = await seed();
    const d = await t.save({ deliveredOn: inDays(-1) });
    expect(await t.book(d)).toMatchObject({ order: "DELIVERED" });
    expect(await events(t.tenantId, MARK)).toBe(0);
  }, 60_000);
});
