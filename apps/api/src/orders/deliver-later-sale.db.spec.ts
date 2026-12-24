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

import { BadRequestException, ConflictException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { randomUUID } from "crypto";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { calendarDateFromIso, startOfCalendarDay } from "../common/calendar-date";
import { describeDb } from "../common/testing/db-spec";
import { buildInvoiceLedHarness } from "../invoices/correction/testing/invoice-led-db-harness";
import { CustomerOrderSuggestionsService } from "../customers/customer-order-suggestions.service";
import { InvoiceSaleDeleter } from "../invoices/delete-cancels-sale";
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
    await h.prisma.returnItem.deleteMany(w);
    await h.prisma.return.deleteMany(w);
    await h.prisma.regulatedSalesLedger.deleteMany(w);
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
    await h.prisma.trackedCategory.deleteMany(w);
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
    const voider = new InvoiceSaleVoider(
      h.prisma,
      h.invoicesService,
      h.orders,
      h.orders.featureConfig as never,
    );
    voider.onModuleInit();
    new InvoiceSaleDeleter(voider).onModuleInit();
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

  async function seed({ led = true, regulated = false } = {}) {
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
    if (regulated) {
      const category = await prisma.trackedCategory.create({
        data: { tenantId, name: `cat-${slug}`, invoiceTreatment: "SEPARATE_INVOICE" } as never,
      });
      await prisma.product.update({
        where: { id: single.id },
        data: { trackedCategoryId: category.id },
      });
    }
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
    /** "Record return" on the order: one piece, for store credit. */
    const recordReturn = (orderId: string) =>
      prisma.return.create({
        data: {
          tenantId,
          orderId,
          customerId: customer.id,
          reason: "QUALITY_ISSUE",
          kind: "INLINE",
          status: "REFUNDED",
          creditNoteId: memo.id,
          items: { create: { tenantId, productId: single.id, qty: 1, sourceOrderId: orderId } },
        },
      });
    const addDraft = async (d: Doc) => {
      const first = await prisma.invoice.findUniqueOrThrow({ where: { id: d.id } });
      await prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderId: d.orderId,
          invoiceNumber: `${first.invoiceNumber}-B`,
          subtotal: 0,
          total: 0,
        } as never,
      });
    };
    const invoices = (d: Doc) =>
      prisma.invoice.findMany({ where: { orderId: d.orderId }, orderBy: { createdAt: "asc" } });
    return {
      tenantId,
      user,
      inTenant,
      save,
      token,
      markDelivered,
      page,
      voidIt,
      book,
      putOnRun,
      recordReturn,
      addDraft,
      invoices,
    };
  }
  /** The date is set, the timers run: the database client needs them. */
  const clock = (now: Date) =>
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
    clock(now);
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

  const NO_CREDIT = { appliedCreditNotes: [] };
  const remove = (t: Awaited<ReturnType<typeof seed>>, id: string) =>
    t.inTenant(() => h.invoicesService.deleteInvoice(id, t.user));
  const CANCELLED = {
    order: "CANCELLED",
    invoice: "gone",
    shelf: [100, 100],
    moves: 4,
    creditUsed: 0,
    creditHeld: 0,
  };

  it("W-2883 Delete: the invoice is gone, the sale cancelled, goods and credit back, once when pressed twice at once", async () => {
    const t = await seed();
    const d = await t.save(NO_CREDIT);
    const presses = await Promise.allSettled([remove(t, d.id), remove(t, d.id)]);
    expect(presses.map((p) => p.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await t.book(d)).toMatchObject(CANCELLED);
    expect(await events(t.tenantId, "invoice.deleted")).toBe(1);
    expect(await events(t.tenantId, "order.cancelled")).toBe(1);
  }, 60_000);

  it("W-2883 Delete is all or nothing: a cancel that fails keeps the draft, and a second press works", async () => {
    const t = await seed();
    const d = await t.save(NO_CREDIT);
    const before = await t.book(d);
    jest
      .spyOn(h.orders, "settleStockForEdit" as never)
      .mockRejectedValueOnce(new BadRequestException("stock") as never);
    expect(await refusal(remove(t, d.id))).toMatchObject({ message: "stock" });
    expect(await t.book(d)).toEqual(before);
    await remove(t, d.id);
    expect(await t.book(d)).toMatchObject(CANCELLED);
  }, 60_000);

  const SAID = "The order changed while it was being cancelled — review it and try again.";
  const changed = () =>
    new ConflictException({ code: API_ERROR_CODES.ORDER_CHANGED_DURING_EDIT, message: SAID });

  it("W-2883 Delete when the sale changes at that moment: it presses again itself, everything once", async () => {
    const { t, d } = await twoNotes();
    const cancel = jest.spyOn(h.orders, "cancelOrderInTx").mockRejectedValueOnce(changed());
    await remove(t, d.id);
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(await t.book(d)).toMatchObject(CANCELLED);
    expect(await notes(t.tenantId)).toEqual([
      [0, "ISSUED"],
      [0, "ISSUED"],
    ]);
    expect(await released(t.tenantId)).toBe(2);
    expect(await events(t.tenantId, "invoice.deleted")).toBe(1);
    expect(await events(t.tenantId, "order.cancelled")).toBe(1);
  }, 60_000);

  it("W-2883 Delete when the sale changes both times: says so, nothing written", async () => {
    const { t, d } = await twoNotes();
    const before = [await t.book(d), await notes(t.tenantId)];
    const cancel = jest.spyOn(h.orders, "cancelOrderInTx").mockRejectedValue(changed());
    expect((await refusal(remove(t, d.id))).message).toBe(SAID);
    expect(cancel).toHaveBeenCalledTimes(2);
    expect([await t.book(d), await notes(t.tenantId)]).toEqual(before);
    expect(await events(t.tenantId, "invoice.deleted")).toBe(0);
  }, 60_000);

  type Seeded = Awaited<ReturnType<typeof seed>>;
  /** A return row on `orderId`, one piece of its first product line. */
  const returned = async (t: Seeded, orderId: string, data: object) => {
    const order = await h.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    const item = await h.prisma.orderItem.findFirstOrThrow({
      where: { orderId, productId: { not: null } },
    });
    await h.prisma.return.create({
      data: {
        tenantId: t.tenantId,
        orderId,
        customerId: order.customerId,
        reason: "DAMAGED",
        items: { create: [{ tenantId: t.tenantId, productId: item.productId!, qty: 1 }] },
        ...data,
      } as never,
    });
  };
  const back = async (t: Seeded, d: Doc) => {
    await deliver(t, d.orderId);
    await move(t, d.orderId, "CONFIRMED", "reopened");
  };
  const shipped = async (t: Seeded, d: Doc) => {
    jest.restoreAllMocks(); // a second spy on this method would call itself
    const mode = h.orders.featureConfig.getEffectiveMode.bind(h.orders.featureConfig);
    jest
      .spyOn(h.orders.featureConfig, "getEffectiveMode" as never)
      .mockImplementation((async (id: string, key: string) =>
        key === "fulfilment_model" ? "ship" : mode(id, key)) as never);
    await h.prisma.order.update({ where: { id: d.orderId }, data: { fulfillPath: "SHIP" } });
    await move(t, d.orderId, "CONFIRMED");
    await move(t, d.orderId, "OUT_FOR_DELIVERY");
  };
  const inlineMemo = async (t: Seeded, d: Doc, credited: boolean) => {
    const other = await t.save(NO_CREDIT);
    const item = await h.prisma.invoiceItem.findFirstOrThrow({
      where: { invoiceId: d.id, productId: { not: null } },
    });
    const memo = await h.prisma.creditNote.findFirstOrThrow({ where: { tenantId: t.tenantId } });
    await returned(t, other.orderId, {
      kind: "INLINE",
      status: credited ? "PROCESSED" : "PENDING",
      creditNoteId: credited ? memo.id : null,
      items: {
        create: [
          {
            tenantId: t.tenantId,
            productId: item.productId!,
            qty: 1,
            sourceOrderId: d.orderId,
            sourceInvoiceItemId: item.id,
          },
        ],
      },
    });
  };
  const paid = (method: string, status: string) => async (t: Seeded, d: Doc) => {
    await h.prisma.invoicePayment.create({
      data: { tenantId: t.tenantId, invoiceId: d.id, amount: 1, method, status } as never,
    });
  };

  const STATES: Array<[string, (t: Seeded, d: Doc) => Promise<unknown>]> = [
    [
      "stock short",
      (t) =>
        h.prisma.product.updateMany({
          where: { tenantId: t.tenantId },
          data: { currentStock: -5 },
        }),
    ],
    [
      "a return, delivered then stepped back",
      async (t, d) => {
        await back(t, d);
        await returned(t, d.orderId, { status: "APPROVED" });
      },
    ],
    [
      "a cash refund, delivered then stepped back",
      async (t, d) => {
        await back(t, d);
        await returned(t, d.orderId, {
          status: "REFUNDED",
          refundMethod: "EXTERNAL_REFUND",
          refundAmount: 1,
          refundedAt: new Date(),
        });
      },
    ],
    ["a credit memo for returned goods", (t, d) => inlineMemo(t, d, true)],
    ["a return not yet credited", (t, d) => inlineMemo(t, d, false)],
    ["a payment", paid("CASH", "PAID")],
    ["a draft check", paid("CHECK", "DRAFT")],
    [
      "a credit memo made from this invoice",
      async (t, d) => {
        const memo = await h.prisma.creditNote.findFirstOrThrow({
          where: { tenantId: t.tenantId },
        });
        await h.prisma.creditNote.update({ where: { id: memo.id }, data: { invoiceId: d.id } });
      },
    ],
    ["shipped with the carrier", shipped],
    [
      "shipped then stepped back",
      async (t, d) => {
        await shipped(t, d);
        await move(t, d.orderId, "CONFIRMED", "reopened");
      },
    ],
  ];

  it.each(STATES)(
    "W-2883 Delete with %s: no refusal the old delete would not give",
    async (name, arrange) => {
      const press = async (marked: boolean) => {
        const t = await seed();
        const d = await t.save(NO_CREDIT);
        if (!marked)
          await h.prisma.auditLog.deleteMany({ where: { tenantId: t.tenantId, action: MARK } });
        await arrange(t, d);
        const said = await refusal(remove(t, d.id));
        return { said: said === "done" ? "done" : said.message, book: await t.book(d) };
      };
      const plain = await press(false);
      const ours = await press(true);
      process.stdout.write(
        `STATE ${name} | old: ${plain.said} ${plain.book.order} | new: ${ours.said} ${ours.book.order} ${ours.book.invoice} ${ours.book.shelf}\n`,
      );
      const same = (said: string) => said.replace(/CN-[\w-]+/, "CN"); // each business's own memo number
      expect(same(ours.said)).toBe(same(plain.said));
    },
    120_000,
  );

  it("W-2883 Delete of any other draft is as before: the order stays and nothing is restocked", async () => {
    const plain = await seed();
    const unmarked = await plain.save(NO_CREDIT);
    await h.prisma.auditLog.deleteMany({ where: { tenantId: plain.tenantId, action: MARK } });
    const out = await seed();
    const gone = await out.save(NO_CREDIT);
    await setOrder(gone.orderId, "OUT_FOR_DELIVERY");
    for (const [t, d, order] of [
      [plain, unmarked, "PENDING"],
      [out, gone, "OUT_FOR_DELIVERY"],
    ] as const) {
      await remove(t, d.id);
      expect(await t.book(d)).toMatchObject({
        order,
        invoice: "gone",
        shelf: [85, 96],
        creditHeld: 0,
      });
    }
  }, 60_000);

  const released = (tenantId: string) => events(tenantId, "payment.released");
  const notes = async (tenantId: string) =>
    (
      await h.prisma.creditNote.findMany({
        where: { tenantId },
        orderBy: { amount: "desc" },
        select: { amountUsed: true, status: true },
      })
    ).map((n) => [Number(n.amountUsed), n.status]);
  /** A saved deliver-later draft paid partly from two credit notes (10.00 and 7.00). */
  const twoNotes = async () => {
    const t = await seed();
    const d = await t.save();
    const first = await h.prisma.creditNote.findFirstOrThrow({ where: { tenantId: t.tenantId } });
    const second = await h.prisma.creditNote.create({
      data: {
        tenantId: t.tenantId,
        customerId: first.customerId,
        creditNoteNumber: `CN-W2883-${randomUUID().slice(0, 8)}`,
        amount: 7,
        amountUsed: 7,
        status: "APPLIED",
      },
    });
    await h.prisma.invoicePayment.create({
      data: {
        tenantId: t.tenantId,
        invoiceId: d.id,
        amount: 7,
        method: "CREDIT_NOTE",
        status: "PAID",
        creditNoteId: second.id,
      } as never,
    });
    return { t, d };
  };

  it("W-2883 Delete of a draft holding used credit: both notes get it back to the cent, each row audited, once", async () => {
    const { t, d } = await twoNotes();
    expect(await t.book(d)).toMatchObject({ creditRows: 2, creditUsed: 10 });
    const presses = await Promise.allSettled([remove(t, d.id), remove(t, d.id)]);
    expect(presses.map((p) => p.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await t.book(d)).toMatchObject(CANCELLED);
    expect(await notes(t.tenantId)).toEqual([
      [0, "ISSUED"],
      [0, "ISSUED"],
    ]);
    expect(await released(t.tenantId)).toBe(2);
    expect(await h.prisma.invoicePayment.count({ where: { tenantId: t.tenantId } })).toBe(0);
  }, 60_000);

  it.each([
    ["a payment", { method: "CASH", status: "PAID" }],
    ["a draft check", { method: "CHECK", status: "DRAFT" }],
    ["a deposit", { method: "ADVANCE", status: "PAID" }],
    ["a voided row", { method: "CREDIT_NOTE", status: "VOID" }],
    ["a credit row naming no note", { method: "CREDIT_NOTE", status: "PAID" }],
  ])(
    "W-2883 Delete with used credit and %s: refused as before, nothing written",
    async (_n, row) => {
      const { t, d } = await twoNotes();
      await h.prisma.invoicePayment.create({
        data: { tenantId: t.tenantId, invoiceId: d.id, amount: 1, ...row } as never,
      });
      const before = [await t.book(d), await notes(t.tenantId)];
      expect((await refusal(remove(t, d.id))).message).toContain("payment history");
      expect([await t.book(d), await notes(t.tenantId)]).toEqual(before);
      expect(await released(t.tenantId)).toBe(0);
    },
    60_000,
  );

  it("W-2883 Delete: a failure after the credit went back rolls all of it back", async () => {
    const { t, d } = await twoNotes();
    const before = [await t.book(d), await notes(t.tenantId)];
    jest
      .spyOn(h.orders, "settleStockForEdit" as never)
      .mockRejectedValueOnce(new BadRequestException("stock") as never);
    expect(await refusal(remove(t, d.id))).toMatchObject({ message: "stock" });
    expect([await t.book(d), await notes(t.tenantId)]).toEqual(before);
    expect(await released(t.tenantId)).toBe(0);
  }, 60_000);

  it("W-2883 Delete by someone who may not void a sale: never refused; a till sale stays, as before", async () => {
    for (const [fulfillPath, order, shelf] of [
      [undefined, "CANCELLED", [100, 100]],
      ["PICKUP", "PENDING", [85, 96]],
    ] as const) {
      const t = await seed();
      const d = await t.save(NO_CREDIT);
      if (fulfillPath)
        await h.prisma.order.update({ where: { id: d.orderId }, data: { fulfillPath } });
      await h.prisma.user.update({
        where: { id: t.user.sub },
        data: { role: "OPERATOR", deniedPermissionGroups: ["COUNTER"] } as never,
      });
      const clerk = { ...t.user, role: "OPERATOR" } as JwtPayload;
      await t.inTenant(() => h.invoicesService.deleteInvoice(d.id, clerk));
      expect(await t.book(d)).toMatchObject({ order, invoice: "gone", shelf });
    }
  }, 60_000);

  /** Runs `change` between the delete's first look and Void sale's cancel. */
  const meanwhile = (change: () => Promise<unknown>) => {
    const find = h.invoicesService.findOne.bind(h.invoicesService);
    jest.spyOn(h.invoicesService, "findOne").mockImplementationOnce(async (...args) => {
      const read = await find(...args);
      await change();
      return read;
    });
  };

  /** One 80.00 charge, no goods: it is never a shipped line, so Void sale's rule alone takes it after delivery too. */
  const CHARGE = {
    appliedCreditNotes: [],
    shippingFee: 0,
    items: [{ name: "Installation", qty: 1, unitPrice: 80 }],
  };
  const move = (
    t: Awaited<ReturnType<typeof seed>>,
    orderId: string,
    status: string,
    reason?: string,
  ) => t.inTenant(() => h.orders.changeStatus(orderId, { status, reason } as never, t.user));
  const deliver = async (t: Awaited<ReturnType<typeof seed>>, orderId: string) => {
    await move(t, orderId, "CONFIRMED");
    await move(t, orderId, "DELIVERED");
  };
  const lines = async (orderId: string) =>
    (await h.prisma.orderItem.findMany({ where: { orderId } })).map((l) => [
      l.productId ? "goods" : "charge",
      l.status === "CANCELLED",
      Number(l.deliveredQty),
    ]);

  it.each([
    "the order page",
    "a Mark delivered whose send failed",
    "a change between the first read and the lock",
  ])(
    "W-2883 Delete of a delivered sale with only a charge (%s): the order stays and can be billed again",
    async (how) => {
      const t = await seed();
      const d = await t.save(CHARGE);
      const total = (await t.book(d)).total;
      if (how === "the order page") await deliver(t, d.orderId);
      else if (how === "a change between the first read and the lock")
        meanwhile(() => deliver(t, d.orderId));
      else {
        jest.spyOn(h.invoicesService, "send").mockRejectedValueOnce(new Error("send stopped"));
        await expect(t.markDelivered(d)).rejects.toThrow();
      }
      await remove(t, d.id);
      expect(await t.book(d)).toMatchObject({ order: "DELIVERED", invoice: "gone" });
      expect(await lines(d.orderId)).toEqual([["charge", false, 1]]);
      expect(await events(t.tenantId, "order.cancelled")).toBe(0);
      await t.inTenant(() => h.invoicesService.createInvoiceFromOrder(d.orderId));
      const [again, ...more] = await t.invoices(d);
      expect([again.status, Number(again.total), more.length]).toEqual(["DRAFT", total, 0]);
    },
    60_000,
  );

  it("W-2883 Delete after the goods were refused at the door and the charge kept: the order stays, the shelf does not move", async () => {
    const t = await seed();
    const single = await h.prisma.product.findFirstOrThrow({
      where: { tenantId: t.tenantId, unitsPerBox: null },
    });
    const d = await t.save({
      appliedCreditNotes: [],
      items: [...CHARGE.items, { productId: single.id, qty: 4 }],
    });
    for (const l of await h.prisma.orderItem.findMany({ where: { orderId: d.orderId } })) {
      const kept = l.productId ? 0 : 1;
      await h.prisma.deliveryMutation.create({
        data: {
          tenantId: t.tenantId,
          orderId: d.orderId,
          orderItemId: l.id,
          productId: l.productId,
          type: kept ? "DELIVERED" : "REFUSED",
          quantityDelivered: kept,
        } as never,
      });
      await h.prisma.orderItem.update({ where: { id: l.id }, data: { deliveredQty: kept } });
    }
    await setOrder(d.orderId, "DELIVERED");
    const before = await t.book(d);
    await remove(t, d.id);
    expect(await t.book(d)).toMatchObject({ order: "DELIVERED", shelf: before.shelf });
    expect(await events(t.tenantId, "order.cancelled")).toBe(0);
  }, 60_000);

  it.each(["OUT_FOR_DELIVERY", "PARTIALLY_DELIVERED", "REFUSED"])(
    "W-2883 Delete of a charge-only sale that is %s: the order stays as it is",
    async (status) => {
      const t = await seed();
      const d = await t.save(CHARGE);
      await setOrder(d.orderId, status);
      await remove(t, d.id);
      expect(await t.book(d)).toMatchObject({ order: status, invoice: "gone" });
    },
    60_000,
  );

  it.each([
    ["CONFIRMED", "CHARGE"],
    ["PENDING", "CHARGE"],
    ["CONFIRMED", "goods and a charge"],
  ])(
    "W-2883 Delete of a delivered sale reopened to %s (%s): the invoice goes, the order stays",
    async (status, what) => {
      const t = await seed();
      const goods = what !== "CHARGE";
      const single = await h.prisma.product.findFirstOrThrow({
        where: { tenantId: t.tenantId, unitsPerBox: null },
      });
      const d = await t.save(
        goods
          ? { appliedCreditNotes: [], items: [...CHARGE.items, { productId: single.id, qty: 4 }] }
          : CHARGE,
      );
      await deliver(t, d.orderId);
      await move(t, d.orderId, "CONFIRMED", "reopened");
      if (status === "PENDING") await move(t, d.orderId, "PENDING", "reopened");
      const before = await t.book(d);
      const held = await lines(d.orderId);
      expect(held.every(([, , delivered]) => Number(delivered) > 0)).toBe(true);
      await remove(t, d.id);
      expect(await t.book(d)).toMatchObject({
        order: status,
        invoice: "gone",
        shelf: before.shelf,
      });
      expect(await lines(d.orderId)).toEqual(held);
      expect(await events(t.tenantId, "order.cancelled")).toBe(0);
    },
    60_000,
  );

  it("W-2883 Delete while the sale changes: it falls back to the old delete, or refuses with nothing done", async () => {
    const out = await seed();
    const gone = await out.save(NO_CREDIT);
    meanwhile(() => setOrder(gone.orderId, "OUT_FOR_DELIVERY"));
    await remove(out, gone.id);
    expect(await out.book(gone)).toMatchObject({
      order: "OUT_FOR_DELIVERY",
      invoice: "gone",
      shelf: [85, 96],
    });

    const paid = await seed();
    const d = await paid.save(NO_CREDIT);
    const before = await paid.book(d);
    meanwhile(() =>
      h.prisma.invoicePayment.create({
        data: {
          tenantId: paid.tenantId,
          invoiceId: d.id,
          amount: 1,
          method: "CASH",
          status: "PAID",
        } as never,
      }),
    );
    expect((await refusal(remove(paid, d.id))).message).toContain("payment history");
    expect(await paid.book(d)).toEqual(before);
    expect(await events(paid.tenantId, "order.cancelled")).toBe(0);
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

  it("Void that can't cancel the sale voids the draft alone, as today: out with a driver, billed on two drafts, or a return already credited", async () => {
    const out = await seed();
    const gone = await out.save();
    await setOrder(gone.orderId, "OUT_FOR_DELIVERY");
    const split = await seed();
    const half = await split.save();
    await split.addDraft(half);
    const returned = await seed();
    const credited = await returned.save();
    await returned.recordReturn(credited.orderId);
    for (const [t, d, order] of [
      [out, gone, "OUT_FOR_DELIVERY"],
      [split, half, "PENDING"],
      [returned, credited, "PENDING"],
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

  // What master's page reads for the same sale: there a deliver-later sale has no origin row at all.
  it("offered while PENDING only: in every other status the page reads what it reads without the origin row", async () => {
    const t = await seed();
    const d = await t.save();
    const sales = [
      "DRAFT",
      "PENDING",
      "CONFIRMED",
      "OUT_FOR_DELIVERY",
      "PARTIALLY_DELIVERED",
      "DELIVERED",
      "REFUSED",
      "CANCELLED",
    ];
    const read = async () => {
      const seen: Record<string, any> = {};
      for (const status of sales) {
        // eslint-disable-next-line no-await-in-loop
        await setOrder(d.orderId, status);
        // eslint-disable-next-line no-await-in-loop
        const { deliverLater, voidCancelsSale, order, ...rest } = await t.page(d.id);
        const { updatedAt, ...shown } = order;
        seen[status] = { ...rest, order: shown };
      }
      return seen;
    };
    const ours = await read();
    await h.prisma.auditLog.deleteMany({ where: { tenantId: t.tenantId, action: MARK } });
    const { PENDING: plain, ...master } = await read();
    const { PENDING: pending, ...others } = ours;
    expect(others).toEqual(master);
    expect([plain.issueSaleOffered, pending.issueSaleOffered]).toEqual([false, true]);
  }, 60_000);

  it("delivered, then the send fails: finished with the page's own Send, once, on the dates it had", async () => {
    const synced: string[] = [];
    const engine = (h.invoicesService as any).commissionEngine;
    jest
      .spyOn(engine, "syncInvoiceCommissionSafe")
      .mockImplementation(async (...a: unknown[]) => void synced.push(String(a[0])));
    const t = await seed();
    const d = await t.save();
    jest.spyOn(h.invoicesService, "send").mockRejectedValueOnce(new Error("send stopped"));
    await expect(t.markDelivered(d)).rejects.toThrow();
    const [stopped] = await t.invoices(d);
    expect(await t.book(d)).toMatchObject({ order: "DELIVERED", invoice: "DRAFT", moves: 2 });
    expect((await t.page(d.id)).issueSaleOffered).toBe(false);
    synced.length = 0;
    await t.inTenant(() => h.invoicesService.send(d.id));
    const after = {
      ...SAVED,
      order: "DELIVERED",
      invoice: "PARTIAL",
      creditUsed: 10,
      creditRows: 1,
    };
    expect(await t.book(d)).toMatchObject(after);
    expect(synced).toEqual([d.id]);
    const [sent, ...more] = await t.invoices(d);
    expect(more).toEqual([]);
    expect([sent.issueDate, sent.dueDate]).toEqual([stopped.issueDate, stopped.dueDate]);
  }, 60_000);

  it.each([
    ["a deliver-later sale", {}],
    ["a promoted saved draft", { asDraft: true, deliveredOn: undefined }],
  ])(
    "Void pressed between the delivery and the send of %s waits, then answers as for a delivered sale",
    async (_name, more) => {
      const t = await seed();
      const d = await t.save(more);
      const send = h.invoicesService.send.bind(h.invoicesService);
      let voided: Promise<any> | undefined;
      jest.spyOn(h.invoicesService, "send").mockImplementationOnce(async (...args: any) => {
        voided = refusal(t.voidIt(d.id));
        await Promise.race([voided, new Promise((done) => setTimeout(done, 1_500))]);
        return (send as any)(...args);
      });
      await refusal(t.markDelivered(d));
      expect(await voided).toMatchObject({ code: "INVOICE_VOID_DELIVERED_SALE" });
      expect(await t.book(d)).toMatchObject({
        order: "DELIVERED",
        invoice: "PARTIAL",
        total: 60,
        shelf: [85, 96],
        creditUsed: 10,
      });
    },
    60_000,
  );

  it.each<[string, (t: any, d: Doc) => Promise<unknown>]>([
    ["a return was credited", (t, d) => t.recordReturn(d.orderId)],
    ["the driver left with it", (_t, d) => setOrder(d.orderId, "OUT_FOR_DELIVERY")],
    ["it was billed on a second draft", (t, d) => t.addDraft(d)],
    ["it was delivered on the order page", (_t, d) => setOrder(d.orderId, "DELIVERED")],
  ])(
    "the page promised a cancel, but %s: Void still works and says the sale stays",
    async (_n, change) => {
      const t = await seed();
      const d = await t.save();
      expect((await t.page(d.id)).voidCancelsSale).toBe(true);
      await change(t, d);
      expect(await t.voidIt(d.id)).toMatchObject({ saleNotCancelled: true });
      const after = await t.book(d);
      expect(after).toMatchObject({ invoice: "VOID", shelf: [85, 96] });
      expect(after.order).not.toBe("CANCELLED");
    },
    60_000,
  );

  it("two invoices, one voided: the pressed one is issued, what the voided one billed comes back as a draft", async () => {
    const t = await seed({ regulated: true });
    const d = await t.save();
    const [a, b] = await t.invoices(d);
    const [other, pressed] = Number(a.total) === 22 ? [a, b] : [b, a];
    expect([Number(pressed.total), Number(other.total)]).toEqual([38, 22]);
    await t.voidIt(other.id);
    const answer = await t.markDelivered({ ...d, id: pressed.id });
    const rows = (await t.invoices(d)).map((i) => [i.id, i.status, Number(i.total)]);
    const left = answer.leftAsDraft;
    expect(left).toEqual([
      { id: expect.any(String), invoiceNumber: expect.any(String), total: 22 },
    ]);
    expect(rows).toHaveLength(3);
    expect(rows).toEqual(
      expect.arrayContaining([
        [other.id, "VOID", 22],
        [pressed.id, "PARTIAL", 38],
        [left[0].id, "DRAFT", 22],
      ]),
    );
    expect(answer).toMatchObject({ id: pressed.id, status: "PARTIAL" });
    expect((await t.book(d)).shelf).toEqual([85, 96]);
  }, 60_000);

  it("a typed due date stays when the invoice moves to the delivery day; one from the terms follows it", async () => {
    const t = await seed();
    const due = async (more: object, dueIn: number) => {
      const d = await t.save({ appliedCreditNotes: undefined, ...more });
      const saved = new Date(Date.now() - 4 * DAY_MS).toISOString().slice(0, 10);
      const at = (n: number) => new Date(Date.parse(saved) + n * DAY_MS);
      await h.prisma.invoice.update({
        where: { id: d.id },
        data: { issueDate: at(0), dueDate: at(dueIn) },
      });
      await t.markDelivered(d);
      const [row] = await t.invoices(d);
      const gap = (x: Date | null) => Math.round((x!.getTime() - at(0).getTime()) / DAY_MS);
      return [gap(row.issueDate), gap(row.dueDate)];
    };
    expect(await due({ dueDate: inDays(28) }, 28)).toEqual([4, 28]);
    expect(await due({ dueDate: inDays(30), paymentTermsLabel: "Net 30" }, 30)).toEqual([4, 34]);
    // a due date already behind the delivery day is still the one the person typed
    expect(await due({ dueDate: inDays(1) }, 1)).toEqual([4, 1]);
  }, 60_000);

  const NET_30 = { paymentTermsLabel: "Net 30" };
  // The modal sends the changed date alone, so the row keeps its "Net 30".
  const TYPED = { dueDate: "2027-03-15", referenceNumber: "", subject: "" };
  it.each<[string, string, string, object, string | null, object | null, string]>([
    [
      "a date typed in Edit terms stays",
      "2026-12-18",
      "2026-12-22",
      { ...NET_30, dueDate: "2027-01-17" },
      null,
      TYPED,
      "2027-03-15",
    ],
    [
      "an untouched Net 30 counts from the delivery day",
      "2026-12-18",
      "2026-12-22",
      { ...NET_30, dueDate: "2027-01-17" },
      null,
      null,
      "2027-01-21",
    ],
    [
      "Net 30 over a month end",
      "2027-01-31",
      "2027-02-28",
      { ...NET_30, dueDate: "2027-03-02" },
      null,
      null,
      "2027-03-30",
    ],
    [
      "Net 30 on the business's own days",
      "2026-12-18",
      "2026-12-22",
      { ...NET_30, dueDate: "2027-01-17" },
      "America/Los_Angeles",
      null,
      "2027-01-21",
    ],
    [
      "a new invoice date with the due date left as it was",
      "2026-12-18",
      "2026-12-22",
      { ...NET_30, dueDate: "2027-01-17" },
      null,
      { issueDate: new Date("2026-12-20T00:00:00Z") },
      "2027-01-17",
    ],
    [
      "terms changed to Net 15 count from the delivery day",
      "2026-12-18",
      "2026-12-22",
      { ...NET_30, dueDate: "2027-01-17" },
      null,
      { paymentTermsLabel: "Net 15", dueDate: "2027-01-02" },
      "2027-01-06",
    ],
  ])(
    "due date: %s",
    async (_name, saved, delivered, terms, zone, edit, due) => {
      // 7 pm in Los Angeles is the next day in UTC
      const at = (day: string) =>
        zone ? new Date(Date.parse(`${day}T03:00:00Z`) + DAY_MS) : new Date(`${day}T15:00:00Z`);
      const t = await seed();
      if (zone)
        await h.prisma.tenantConfig.create({ data: { tenantId: t.tenantId, timezone: zone } });
      clock(at(saved));
      const d = await t.save({ ...terms, deliveredOn: "2027-06-01" });
      // No door moves the invoice date while the order waits, so that one is written on the row itself.
      if (edit && "issueDate" in edit)
        await h.prisma.invoice.update({ where: { id: d.id }, data: edit as never });
      else if (edit) await t.inTenant(() => h.invoicesService.update(d.id, edit as never, t.user));
      const [before] = await t.invoices(d);
      expect(before.paymentTermsLabel).toBe((edit as any)?.paymentTermsLabel ?? "Net 30");
      clock(at(delivered));
      await t.markDelivered(d);
      const [after] = await t.invoices(d);
      expect([after.issueDate, after.dueDate].map((x) => calendarDateFromIso(x!))).toEqual([
        delivered,
        due,
      ]);
    },
    60_000,
  );

  it("a date typed in Edit terms is also the due date of the draft that comes back", async () => {
    const t = await seed({ regulated: true });
    const d = await t.save({ ...NET_30, dueDate: inDays(30) });
    const [a, b] = await t.invoices(d);
    const [other, pressed] = Number(a.total) === 22 ? [a, b] : [b, a];
    await t.voidIt(other.id);
    await t.inTenant(() => h.invoicesService.update(pressed.id, TYPED as never, t.user));
    const { leftAsDraft } = await t.markDelivered({ ...d, id: pressed.id });
    const live = (await t.invoices(d)).filter((i) => i.status !== "VOID");
    expect(live.map((i) => i.id).sort()).toEqual([pressed.id, leftAsDraft[0].id].sort());
    expect(live.map((i) => calendarDateFromIso(i.dueDate!))).toEqual(["2027-03-15", "2027-03-15"]);
  }, 60_000);

  it("Void that loses a stock write conflict on all three tries saves nothing; pressed again, it works", async () => {
    const t = await seed();
    const d = await t.save();
    const everything = async () => {
      const w = { where: { tenantId: t.tenantId }, orderBy: { id: "asc" as const } };
      return {
        invoices: await h.prisma.invoice.findMany(w),
        invoiceItems: await h.prisma.invoiceItem.findMany(w),
        payments: await h.prisma.invoicePayment.findMany(w),
        orders: await h.prisma.order.findMany(w),
        orderItems: await h.prisma.orderItem.findMany(w),
        products: await h.prisma.product.findMany(w),
        moves: await h.prisma.stockMovement.findMany(w),
        credit: await h.prisma.creditNote.findMany(w),
        held: await h.prisma.orderCreditNote.findMany({ where: { orderId: d.orderId } }),
        audit: await h.prisma.auditLog.findMany(w),
      };
    };
    const before = await everything();
    const cancel = h.orders.cancelOrderInTx.bind(h.orders);
    let wrote = 0;
    // every write of the cancel is made, then the database turns the transaction down
    const spy = jest.spyOn(h.orders, "cancelOrderInTx").mockImplementation(async (...a: any) => {
      await (cancel as any)(...a);
      wrote += await a[0].order.count({ where: { id: d.orderId, status: "CANCELLED" } });
      throw Object.assign(new Error("write conflict"), { code: "P2034" });
    });
    expect(await refusal(t.voidIt(d.id))).toMatchObject({ code: "LOCK_UNAVAILABLE" });
    expect(wrote).toBe(3);
    expect(await everything()).toEqual(before);
    spy.mockRestore();
    await t.voidIt(d.id);
    expect(await t.book(d)).toMatchObject({
      order: "CANCELLED",
      invoice: "VOID",
      shelf: [100, 100],
      creditUsed: 0,
      creditHeld: 0,
    });
  }, 60_000);
});
