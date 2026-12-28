/**
 * W-3175, real Postgres: an admin corrects a delivered line while the order stays Delivered. Real OrdersService, InvoicesService
 * and stock settle (the invoice-led harness). The start of every case: 10 A at 50.00 (500.00), delivered on 1 Dec, 90 on the
 * shelf, a sent invoice, the invoice-first switch off, an admin. Every case reads the whole outcome: the order's status and
 * day, its lines (quantity / delivered / billed), the invoice, shelf and On hand, payments, credit and the correction log.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-w3175-<run>-<n>` tenants approved by `assertTestTenant`.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { Logger } from "@nestjs/common";
import { describeDb } from "../common/testing/db-spec";
import { EncryptionService } from "../common/encryption.service";
import { IdempotencyService } from "../common/idempotency.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { NumberingService } from "../import/numbering.service";
import { readStockPositions } from "../inventory/stock-position";
import { buildInvoiceLedHarness } from "../invoices/correction/testing/invoice-led-db-harness";
import { INVOICE_EDIT_MOVES_STOCK_KEY } from "../invoices/invoice-led";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { InlineReturnsQuoteService } from "../returns/inline-returns-quote.service";
import { InlineReturnsService } from "../returns/inline-returns.service";
import { ReturnsService } from "../returns/returns.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { FULFILMENT_MODEL_KEY } from "./order-status-invoicing";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const DAY = "2026-12-01";
let seq = 0;

describeDb("W-3175: a delivered line changed while the order stays Delivered", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  const tenants: string[] = [];
  const shipBilled = new Set<string>(); // the businesses that bill a carrier order at shipment

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    const { prisma } = h;
    const modeOf = h.orders.featureConfig.getEffectiveMode;
    h.orders.featureConfig.getEffectiveMode = async (tenantId: string, key: string) =>
      key === FULFILMENT_MODEL_KEY && shipBilled.has(tenantId) ? "ship" : modeOf(tenantId, key);
    const systemConfig = new SystemConfigService(
      prisma,
      new EncryptionService({ get: () => undefined } as any),
    );
    const numbering = new NumberingService(prisma);
    const ledger = new RegulatedLedgerService(prisma);
    const gateway = { emitCreditNoteCreated: jest.fn() };
    const creditNotes = Object.assign(Object.create(CreditNotesService.prototype), {
      prisma,
      gateway,
      ledger,
      numbering,
      commissionEngine: {
        syncInvoiceCommissionSafe: async () => undefined,
        syncOrderInvoices: async () => undefined,
        removeInvoiceCommission: async () => undefined,
      },
      logger: new Logger("w3175-credit"),
    });
    h.orders.inlineReturns = Object.assign(Object.create(InlineReturnsService.prototype), {
      prisma,
      gateway,
      ledger,
      creditNotes,
      numbering,
      addonService: { hasAddon: async () => true },
      quoteService: new (InlineReturnsQuoteService as any)(prisma, systemConfig, undefined, {
        getEffectiveMode: async () => "ship",
      }),
      idempotency: new IdempotencyService(),
    });
  }, 120_000);

  afterAll(async () => {
    const p = h?.prisma as any;
    for (const tenantId of tenants) {
      for (const model of [
        "auditLog",
        "stockMovement",
        "deliveryMutation",
        "orderCreditNote",
        "returnItem",
        "return",
        "creditNoteItem",
        "creditNote",
        "advancePayment",
        "invoicePayment",
        "regulatedFiling",
        "regulatedSalesLedger",
        "invoiceItem",
        "invoice",
        "orderRevision",
        "orderItem",
        "order",
        "routeRun",
        "route",
        "driver",
        "customer",
        "product",
        "trackedCategory",
        "tenantFeatureConfig",
        "systemConfig",
        "user",
      ])
        // eslint-disable-next-line no-await-in-loop
        await p[model].deleteMany({ where: { tenantId } }).catch(() => undefined);
      // eslint-disable-next-line no-await-in-loop
      await p.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
    }
    await p?.$disconnect();
  }, 120_000);

  type SeedOpts = {
    two?: boolean; // a second line, 5 B at 10.00
    boxed?: boolean; // A is 2 boxes of 10 at 50.00 a box
    pack?: number; // A is sold as a plain 10, with this box size already set; 1000 on the shelf
    loose?: number; // with `pack`: sold as this many pieces instead
    led?: boolean; // the invoice-first switch
    regulated?: boolean;
    noDay?: boolean;
  };
  /** The sale as the app makes it (order, stock, sent invoice), then delivered on 1 Dec. */
  async function seed(o: SeedOpts = {}) {
    const { prisma } = h;
    seq += 1;
    const slug = assertTestTenant(`qa-w3175-${RUN}-${seq}`, "delivered-line-while-delivered");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `w3175 ${slug}` } })).id;
    tenants.push(tenantId);
    if (o.led) {
      h.switchOn.add(tenantId);
      await prisma.tenantFeatureConfig.create({
        data: { tenantId, featureKey: INVOICE_EDIT_MOVES_STOCK_KEY, mode: "on", reason: "seed" },
      } as any);
    }
    const mkUser = async (role: string) =>
      (
        await prisma.user.create({
          data: {
            email: `${role}-${slug}@example.invalid`,
            username: `${role}-${slug}`,
            role: role as any,
            tenantId,
          },
        })
      ).id;
    const adminId = await mkUser("TENANT_ADMIN");
    const customerId = (
      await prisma.customer.create({
        data: {
          userId: await mkUser("CUSTOMER"),
          businessName: "Acme Retail",
          contactName: "Tester",
          tenantId,
        },
      })
    ).id;
    const category = o.regulated
      ? await prisma.trackedCategory.create({ data: { tenantId, name: `cat ${slug}` } })
      : null;
    const product = async (tag: string, price: number, more: object = {}) =>
      (
        await prisma.product.create({
          data: {
            name: `${tag} ${slug}`,
            unit: "Box",
            pricePerUnit: price,
            currentStock: 100,
            tenantId,
            ...more,
          },
        })
      ).id;
    const a = await product("A", 50, {
      ...(o.boxed ? { unitsPerBox: 10 } : {}),
      ...(o.pack ? { unitsPerBox: o.pack, currentStock: 1000 } : {}),
      ...(category ? { trackedCategoryId: category.id } : {}),
    });
    const b = await product("B", 10);
    const c = await product("C", 10);
    const user = (role = "TENANT_ADMIN") =>
      ({
        sub: adminId,
        username: "admin",
        role,
        status: "ACTIVE",
        forcePasswordChange: false,
        tenantId,
        tenantSlug: slug,
      }) as any;
    const run = <T>(fn: () => Promise<T>) => h.tenantCtx.run(tenantId, fn);
    const invoice: any = await run(() =>
      h.orders.createSale(
        {
          customerId,
          items: [
            o.boxed
              ? { productId: a, qty: 20, boxes: 2, pieces: 0 }
              : o.loose
                ? { productId: a, qty: o.loose, boxes: 0, pieces: o.loose }
                : { productId: a, qty: 10 },
            ...(o.two ? [{ productId: b, qty: 5 }] : []),
          ],
          deliveredNow: true,
        },
        user(),
      ),
    );
    const orderId = invoice.orderId as string;
    await prisma.order.update({
      where: { id: orderId },
      data: { deliveredAt: o.noDay ? null : new Date(`${DAY}T18:00:00Z`) },
    });
    const lines = await prisma.orderItem.findMany({ where: { orderId } });
    const lineOf = (productId: string) => lines.find((l) => l.productId === productId)?.id ?? "";
    return {
      tenantId,
      customerId,
      categoryId: category?.id ?? "",
      orderId,
      invoiceId: invoice.id as string,
      a,
      b,
      c,
      lineA: lineOf(a),
      lineB: lineOf(b),
      user,
      run,
      mkUser,
    };
  }
  type Seeded = Awaited<ReturnType<typeof seed>>;

  /** Everything the case may move, as one comparable value. Lines are in the order A, B, C. */
  async function read(s: Seeded) {
    const p = h.prisma;
    const w = { where: { tenantId: s.tenantId } };
    const order = await p.order.findUniqueOrThrow({
      where: { id: s.orderId },
      include: { lineItems: true },
    });
    const invoices = await p.invoice.findMany({ where: { orderId: s.orderId } });
    const ids = [s.a, s.b, s.c];
    const at = (id: string | null) => ids.indexOf(id ?? "");
    const pos = await s.run(() => readStockPositions(p.forTenant() as never, s.tenantId, ids));
    const stock = ids.map((id) => pos.items.find((i: any) => i.productId === id) as any);
    const audits = await p.auditLog.findMany(w);
    return {
      order: `${order.status} ${order.deliveredAt?.toISOString().slice(0, 10) ?? "no day"} ${Number(order.total)}`,
      lines: [...order.lineItems]
        .sort((x, y) => at(x.productId) - at(y.productId))
        .map(
          (l) =>
            `${Number(l.qty)}/${Number(l.deliveredQty)}/${Number(l.invoicedQty)}` +
            (l.status === "CANCELLED" ? " off" : ""),
        )
        .join(", "),
      invoice: invoices.map((i) => `${i.status} ${Number(i.total)}`).join(", "),
      shelf: stock.map((i) => i.availablePieces),
      onHand: stock.map((i) => i.onHandPieces),
      credit: (await p.advancePayment.findMany(w)).map((c) => Number(c.balance)),
      log: audits.filter((r) => r.action === "order.line-corrected").length,
    };
  }
  type State = Awaited<ReturnType<typeof read>>;

  const save = (s: Seeded, items: any[], more: object = {}, role?: string) =>
    s
      .run(() =>
        h.orders.updateOrderItems(s.orderId, { replaceAll: false, items, ...more }, s.user(role)),
      )
      .then(
        () => "saved",
        (e: any) => `${e?.status} ${e?.response?.code}: ${e?.response?.message ?? e?.message}`,
      );
  const pageLines = async (s: Seeded, role?: string) => {
    const o: any = await s.run(() => h.orders.findOne(s.orderId, s.user(role)));
    return o.lineItems.find((l: any) => l.id === s.lineA);
  };

  // --- the shapes a case starts from ---------------------------------------------------------------------------------
  const money = (s: Seeded, total: number, status?: string) =>
    h.prisma.invoice.update({
      where: { id: s.invoiceId },
      data: { total, subtotal: total, ...(status ? { status: status as any } : {}) },
    });
  const pay = (amount: number) => async (s: Seeded) => {
    await h.prisma.invoicePayment.create({
      data: {
        invoiceId: s.invoiceId,
        amount,
        method: "CASH",
        tenantId: s.tenantId,
        status: "PAID",
        paidAt: new Date(`${DAY}T19:00:00Z`),
      } as any,
    });
    await money(s, 500, amount >= 500 ? "PAID" : "PARTIAL");
  };
  /** The line and its invoice say `qty`; 10 were handed over. */
  const lineSays = (qty: number) => async (s: Seeded) => {
    const row = { qty, subtotal: qty * 50 };
    await h.prisma.orderItem.update({ where: { id: s.lineA }, data: { ...row, invoicedQty: qty } });
    await h.prisma.invoiceItem.updateMany({ where: { orderItemId: s.lineA }, data: row });
    await money(s, qty * 50);
    await h.prisma.order.update({
      where: { id: s.orderId },
      data: { total: qty * 50, subtotal: qty * 50 },
    });
    await h.prisma.stockMovement.updateMany({
      where: { reference: `ORDER:${s.orderId}`, productId: s.a, type: "SALE" },
      data: { quantity: -Math.max(qty, 10) }, // what such a sale books; 10 left in any case
    });
  };
  const evidence = (s: Seeded, driverId: string | null = null) =>
    h.prisma.deliveryMutation.create({
      data: {
        orderId: s.orderId,
        orderItemId: s.lineA,
        productId: s.a,
        driverId,
        type: "DELIVERED",
        quantityDelivered: 10,
        tenantId: s.tenantId,
      },
    });
  const byDriver = async (s: Seeded) => {
    const d = await h.prisma.driver.create({
      data: { userId: await s.mkUser("DRIVER"), tenantId: s.tenantId } as any,
    });
    await evidence(s, d.id);
  };
  const closedRun = async (s: Seeded) => {
    const { tenantId } = s;
    const route = await h.prisma.route.create({ data: { name: "Acme route", tenantId } });
    const run = await h.prisma.routeRun.create({
      data: {
        tenantId,
        routeId: route.id,
        status: "COMPLETED",
        scheduledDate: new Date(`${DAY}T00:00:00Z`),
      },
    });
    await h.prisma.order.update({ where: { id: s.orderId }, data: { routeRunId: run.id } });
  };
  const liveReturn = (s: Seeded) =>
    h.prisma.return.create({
      data: {
        tenantId: s.tenantId,
        orderId: s.orderId,
        customerId: s.customerId,
        reason: "EXCESS_ORDER",
        status: "PENDING",
      } as any,
    });
  const memoOn = async (s: Seeded) => {
    const line = await h.prisma.invoiceItem.findFirstOrThrow({ where: { orderItemId: s.lineA } });
    await h.prisma.creditNote.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        invoiceId: s.invoiceId,
        creditNoteNumber: `CN-${s.lineA.slice(0, 8)}`,
        amount: 200,
        status: "ISSUED",
        items: {
          create: [{ tenantId: s.tenantId, invoiceItemId: line.id, qty: 4, amount: 200 }],
        },
      } as any,
    });
  };
  /** A carrier order the business bills at shipment, part of it still on its way. */
  const withCarrier = async (s: Seeded) => {
    shipBilled.add(s.tenantId);
    await h.prisma.order.update({
      where: { id: s.orderId },
      data: { status: "PARTIALLY_DELIVERED", fulfillPath: "SHIP", shippedAt: new Date() },
    });
  };
  const partBilled = async (s: Seeded) => {
    await h.prisma.invoiceItem.deleteMany({ where: { orderItemId: s.lineB } });
    await h.prisma.orderItem.update({ where: { id: s.lineB }, data: { invoicedQty: 0 } });
    await money(s, 500);
  };
  const typedFee = async (s: Seeded) => {
    await h.prisma.invoiceItem.create({
      data: {
        invoiceId: s.invoiceId,
        description: "Typed fee",
        qty: 1,
        unitPrice: 25,
        subtotal: 25,
        tenantId: s.tenantId,
      } as any,
    });
    await money(s, 525);
  };
  const soldByCase = (s: Seeded) =>
    h.prisma.orderItem.update({
      where: { id: s.lineA },
      data: { unitLabel: "Case", boxes: 10, unitsPerBox: 1 },
    });
  const neverBilled = async (s: Seeded) => {
    await h.prisma.invoiceItem.deleteMany({ where: { invoiceId: s.invoiceId } });
    await h.prisma.invoice.delete({ where: { id: s.invoiceId } });
    await h.prisma.orderItem.update({ where: { id: s.lineA }, data: { invoicedQty: 0 } });
  };

  // --- the saves -----------------------------------------------------------------------------------------------------
  const lower = (s: Seeded) => [{ id: s.lineA, qty: 7, correctDelivered: true }];
  const takeOff = (s: Seeded) => [{ id: s.lineA, action: "DELETE", deliveredTo: 0 }];
  const swap = (s: Seeded) => [...takeOff(s), { productId: s.c, qty: 8, unitPrice: 10 }];

  /** The outcome of a saved case: what differs from an unpaid sale with nothing corrected is named by the case. */
  const after = (
    total: number,
    lines: string,
    shelf: number[],
    more: Partial<State> = {},
    log = 1,
  ): State => ({
    order: `DELIVERED ${DAY} ${total}`,
    lines,
    invoice: `SENT ${total}`,
    shelf,
    onHand: shelf, // nothing delivered is still in the building
    credit: [],
    log,
    ...more,
  });

  type Case = {
    name: string;
    seed?: SeedOpts;
    shape?: (s: Seeded) => Promise<unknown>;
    items: (s: Seeded) => any[];
    want: State;
    /** The switch on, measured on master: its own log count, or "refused" (nothing written). */
    led?: number | "refused";
  };

  // Refused on master ("Reopen the order to correct delivered items."), saved now.
  const opened: Case[] = [
    { name: "T-1 10 to 7", items: lower, want: after(350, "7/7/7", [93, 100, 100]) },
    {
      name: "T-2 10 to 7, no delivery day on record: the day stays empty",
      seed: { noDay: true },
      items: lower,
      want: after(350, "7/7/7", [93, 100, 100], { order: "DELIVERED no day 350" }),
    },
    {
      name: "T-2 a carrier order that arrived, no arrival day",
      seed: { noDay: true },
      shape: (s) =>
        h.prisma.order.update({
          where: { id: s.orderId },
          data: { fulfillPath: "SHIP", shippedAt: new Date("2026-11-30T12:00:00Z") },
        }),
      items: lower,
      want: after(350, "7/7/7", [93, 100, 100], { order: "DELIVERED no day 350" }),
    },
    {
      name: "T-3 take off one of two",
      seed: { two: true },
      items: takeOff,
      want: after(50, "0/0/0 off, 5/5/5", [100, 95, 100]),
    },
    {
      name: "T-4 swap: A off, 8 C on",
      items: swap,
      want: after(80, "0/0/0 off, 8/8/8", [100, 100, 92]),
    },
    {
      name: "T-5 2 boxes to 1 box 5 pieces",
      seed: { boxed: true },
      items: (s) => [{ id: s.lineA, qty: 15, boxes: 1, pieces: 5, correctDelivered: true }],
      want: after(75, "15/15/15", [85, 100, 100]),
    },
    {
      name: "T-6 paid 200 of 500, 10 to 7",
      shape: pay(200),
      items: lower,
      want: after(350, "7/7/7", [93, 100, 100], { invoice: "PARTIAL 350" }),
    },
    {
      name: "T-6 paid 400 of 500, 10 to 7",
      shape: pay(400),
      items: lower,
      want: after(350, "7/7/7", [93, 100, 100], { invoice: "PAID 350", credit: [50] }),
    },
    {
      name: "T-6 paid in full, 10 to 7",
      shape: pay(500),
      items: lower,
      want: after(350, "7/7/7", [93, 100, 100], { invoice: "PAID 350", credit: [150] }),
    },
    {
      name: "T-6 paid in full, swap",
      shape: pay(500),
      items: swap,
      want: after(80, "0/0/0 off, 8/8/8", [100, 100, 92], { invoice: "PAID 80", credit: [420] }),
    },
    {
      name: "T-6 draft invoice, 10 to 7",
      shape: (s) => money(s, 500, "DRAFT"),
      items: lower,
      want: after(350, "7/7/7", [93, 100, 100], { invoice: "DRAFT 350" }),
    },
    {
      name: "never billed, 10 to 7",
      shape: neverBilled,
      items: lower,
      want: after(350, "7/7/0", [93, 100, 100], { invoice: "" }),
    },
    {
      name: "T-7 A lower, B more in one save",
      seed: { two: true },
      items: (s) => [...lower(s), { id: s.lineB, qty: 6 }],
      want: after(410, "7/7/7, 6/6/6", [93, 94, 100]),
      led: "refused",
    },
    {
      name: "A lower, a new price on B, C added",
      seed: { two: true },
      items: (s) => [
        ...lower(s),
        { id: s.lineB, unitPrice: 9 },
        { productId: s.c, qty: 2, unitPrice: 10 },
      ],
      want: after(415, "7/7/7, 5/5/5, 2/2/2", [93, 95, 98]),
      led: 2,
    },
    {
      name: "T-8 line says 7, 10 handed over: never left",
      shape: lineSays(7),
      items: (s) => [{ id: s.lineA, deliveredTo: 7, deliveredReason: "never left" }],
      want: after(350, "7/7/7", [93, 100, 100]),
    },
    {
      name: "T-8 line says 7, 10 handed over: the customer has them",
      shape: lineSays(7),
      items: (s) => [{ id: s.lineA, customerHas: true, deliveredReason: "has them" }],
      want: after(350, "7/10/7", [90, 100, 100]),
    },
    {
      name: "line says 12, 10 handed over: 12 to 11",
      shape: lineSays(12),
      items: (s) => [{ id: s.lineA, qty: 11, correctDelivered: true }],
      want: after(550, "11/11/11", [91, 100, 100]),
    },
    {
      name: "line says 12, 10 handed over: 12 to 10",
      shape: lineSays(12),
      items: (s) => [{ id: s.lineA, qty: 10, correctDelivered: true }],
      want: after(500, "10/10/10", [92, 100, 100]),
    },
    {
      name: "the office recorded 10, 10 to 7",
      shape: (s) => evidence(s),
      items: lower,
      want: after(350, "7/7/7", [93, 100, 100]),
    },
    {
      name: "6 of 10 billed, lowered to 6",
      shape: async (s) => {
        await h.prisma.invoiceItem.updateMany({
          where: { orderItemId: s.lineA },
          data: { qty: 6, subtotal: 300 },
        });
        await h.prisma.orderItem.update({ where: { id: s.lineA }, data: { invoicedQty: 6 } });
        await money(s, 300);
      },
      items: (s) => [{ id: s.lineA, qty: 6, correctDelivered: true }],
      want: after(300, "6/6/6", [94, 100, 100]),
    },
  ];

  // Saved on master, and the same figures now.
  const kept: Case[] = [
    ...([true, undefined] as const).map((correctDelivered): Case => ({
      name: `T-10 raise to 12, flag ${correctDelivered}`,
      items: (s: Seeded) => [{ id: s.lineA, qty: 12, correctDelivered }],
      want: after(600, "12/12/12", [88, 100, 100], {}, 0),
      led: correctDelivered ? 1 : "refused",
    })),
    {
      name: "T-12 a new price with the quantity",
      items: (s) => [{ id: s.lineA, qty: 10, unitPrice: 45 }],
      want: after(450, "10/10/10", [90, 100, 100], {}, 0),
      led: 1,
    },
    {
      name: "T-12 a new line",
      items: (s) => [{ productId: s.c, qty: 5, unitPrice: 10 }],
      want: after(550, "10/10/10, 5/5/5", [90, 100, 95], {}, 0),
    },
    {
      name: "T-12 a note",
      items: (s) => [{ id: s.lineA, qty: 10, notes: "call first" }],
      want: after(500, "10/10/10", [90, 100, 100], {}, 0),
    },
    ...([true, undefined] as const).map((correctDelivered): Case => ({
      name: `T-13 line says 12, the office recorded 10, lowered to 11, flag ${correctDelivered}`,
      shape: async (s: Seeded) => {
        await lineSays(12)(s);
        await evidence(s);
      },
      items: (s: Seeded) => [{ id: s.lineA, qty: 11, correctDelivered }],
      want: after(550, "11/10/11", [91, 100, 100], {}, 0),
      led: correctDelivered ? 1 : "refused",
    })),
    {
      name: "a quantity of 0 with the flag writes nothing",
      items: (s) => [{ id: s.lineA, qty: 0, correctDelivered: true }],
      want: after(500, "10/10/10", [90, 100, 100], {}, 0),
      led: 1,
    },
    {
      name: "a driver recorded it: a new price",
      shape: byDriver,
      items: (s) => [{ id: s.lineA, qty: 10, unitPrice: 45 }],
      want: after(450, "10/10/10", [90, 100, 100], {}, 0),
    },
    {
      name: "a return on the order: a new price",
      shape: liveReturn,
      items: (s) => [{ id: s.lineA, qty: 10, unitPrice: 45 }],
      want: after(450, "10/10/10", [90, 100, 100], {}, 0),
    },
    {
      name: "a driver recorded it, line says 12: lowered to 11 with the flag",
      shape: async (s) => {
        await lineSays(12)(s);
        await byDriver(s);
      },
      items: (s) => [{ id: s.lineA, qty: 11, correctDelivered: true }],
      want: after(550, "11/10/11", [91, 100, 100], {}, 0),
    },
    {
      name: "sold by a unit, raised from 10 to 12 with the flag",
      shape: soldByCase,
      items: (s) => [{ id: s.lineA, qty: 12, unitLabel: "Case", correctDelivered: true }],
      want: after(600, "12/12/12", [88, 100, 100], {}, 0),
      led: 1,
    },
  ];

  // T-9: the page's own shape for a new price on a line it may correct. Master saved it and ignored the price: 500.
  const priced: Case[] = [
    {
      name: "T-9 a new price without a quantity",
      items: (s) => [{ id: s.lineA, action: "UPDATE", unitPrice: 45 }],
      want: after(450, "10/10/10", [90, 100, 100], {}, 0),
      led: 1,
    },
    {
      name: "T-9 on a box and piece line",
      seed: { boxed: true },
      items: (s) => [{ id: s.lineA, action: "UPDATE", unitPrice: 45 }],
      want: after(90, "20/20/20", [80, 100, 100], {}, 0),
      led: 1,
    },
    {
      name: "T-9 the same price again changes nothing",
      items: (s) => [{ id: s.lineA, action: "UPDATE", unitPrice: 50 }],
      want: after(500, "10/10/10", [90, 100, 100], {}, 0),
    },
  ];

  it.each([...opened, ...kept, ...priced].map((c) => [c.name, c] as const))(
    "%s",
    async (_name, c) => {
      const s = await seed(c.seed);
      await c.shape?.(s);
      const answer = await save(s, c.items(s));
      expect({ answer, ...(await read(s)) }).toEqual({ answer: "saved", ...c.want });
    },
    90_000,
  );

  it("a second identical save changes nothing", async () => {
    const s = await seed();
    await save(s, lower(s));
    const once = await read(s);
    await save(s, [{ id: s.lineA, qty: 7 }]);
    expect(await read(s)).toEqual(once);
  }, 90_000);

  it("put back by editing again: 10 to 7 to 10 ends where it began", async () => {
    const s = await seed();
    await save(s, lower(s));
    expect(await save(s, [{ id: s.lineA, qty: 10, correctDelivered: true }])).toBe("saved");
    expect(await read(s)).toEqual(after(500, "10/10/10", [90, 100, 100]));
  }, 90_000);

  // --- T-22: the box size set after the sale ------------------------------------------------------------------------
  const boxOf12Later = (s: Seeded) =>
    h.prisma.product.update({ where: { id: s.a }, data: { unitsPerBox: 12 } });

  // --- T-25 (W-3411): 10 boxes of 24, saved with the order page's own request ------------------------------------------
  /**
   * What the order page sends for a typed count of boxes and loose pieces: `applyCasesPieces`, then `buildItemUpdates`
   * (apps/web, edit-correct-delivered-flag.test.ts pins the same shape). `qty` is in PIECES, never the bare count of boxes.
   */
  const page =
    (boxes: number, pieces = 0, more: object = {}) =>
    async (s: Seeded, role?: string) => {
      const l = await pageLines(s, role);
      const box = Number(l.unitsPerBox ?? l.product.unitsPerBox);
      return [
        {
          id: s.lineA,
          action: "UPDATE",
          qty: boxes * box + pieces,
          boxes,
          pieces,
          ...(l.lineEditMode === "CORRECT" ? { correctDelivered: true } : {}),
          ...more,
        },
      ];
    };
  const FLOOR = "409 LINE_ALREADY_DELIVERED";
  type Typed = ReturnType<typeof page>;
  /** One step: "answer | order total | pieces off the shelf | quantity/delivered". */
  const step = async (s: Seeded, items: any[], role?: string) => {
    const answer = (await save(s, items, {}, role)).split(":")[0];
    return `${answer} ${await figures(s)}`;
  };
  const figures = async (s: Seeded) => {
    const r = await read(s);
    const line = r.lines.split(", ")[0].split("/").slice(0, 2).join("/");
    return `| ${r.order.split(" ").pop()} | ${1000 - r.shelf[0]} | ${line}`;
  };
  const BOX24 = { pack: 24 };
  const officeCounted = (n: number, status: string) => async (s: Seeded) => {
    await evidence(s);
    const { prisma } = h;
    await prisma.deliveryMutation.updateMany({
      where: { orderItemId: s.lineA },
      data: { quantityDelivered: n },
    });
    await prisma.orderItem.update({ where: { id: s.lineA }, data: { deliveredQty: n } });
    await prisma.order.update({ where: { id: s.orderId }, data: { status: status as any } });
  };
  const setBack = (s: Seeded) =>
    s.run(() => h.orders.changeStatus(s.orderId, { status: "CONFIRMED", reason: "o" }, s.user()));
  const oneBoxBack = async (s: Seeded) => {
    const returns: any = (h as any).module.get(ReturnsService);
    await s.run(async () => {
      const items = [{ productId: s.a, qty: 1 }]; // the line still counts boxes
      const dto = { customerId: s.customerId, orderId: s.orderId, reason: "EXCESS_ORDER", items };
      const made = await returns.create(dto, s.user().sub, "TENANT_ADMIN");
      await returns.approve(made.id);
      await returns.receive(made.id, s.user().sub, { restock: true });
    });
  };
  it.each([
    [
      "7, then 11",
      {},
      [page(7), page(11)],
      ["saved | 350 | 168 | 168/168", "saved | 550 | 264 | 264/264"],
    ],
    [
      "7, 5, then 11",
      {},
      [page(7), page(5), page(11)],
      ["saved | 350 | 168 | 168/168", "saved | 250 | 120 | 120/120", "saved | 550 | 264 | 264/264"],
    ],
    [
      "7 boxes and 3 pieces, then 11",
      {},
      [page(7, 3), page(11)],
      ["saved | 356.25 | 171 | 171/171", "saved | 550 | 264 | 264/264"],
    ],
    [
      "11, then 7",
      {},
      [page(11), page(7)],
      ["saved | 550 | 264 | 264/264", "saved | 350 | 168 | 168/168"],
    ],
    [
      "7 sent twice, as after a lost answer",
      {},
      [page(7), page(7)],
      ["saved | 350 | 168 | 168/168", "saved | 350 | 168 | 168/168"],
    ],
    [
      "7 with a new price of 45",
      {},
      [page(7, 0, { unitPrice: 45 })],
      ["saved | 315 | 168 | 168/168"],
    ],
    [
      "a new price alone, then 7",
      {},
      [async (s: Seeded) => [{ id: s.lineA, action: "UPDATE", unitPrice: 45 }], page(7)],
      ["saved | 450 | 240 | 10/10", "saved | 315 | 168 | 168/168"],
    ],
    ["sold as 30 loose pieces, 1 box typed", { loose: 30 }, [page(1)], ["saved | 50 | 24 | 24/24"]],
  ] as Array<[string, SeedOpts, Typed[], string[]]>)(
    "T-25 %s, both switch settings",
    async (_name, seedOpts, typed, want) => {
      for (const led of [false, true]) {
        const s = await seed({ ...BOX24, ...seedOpts, led });
        const got: string[] = [];
        for (const t of typed) got.push(await step(s, await t(s)));
        expect({ led, got }).toEqual({ led, got: want });
        expect((await read(s)).invoice).toBe(`SENT ${want[want.length - 1].split(" | ")[1]}`);
      }
    },
    90_000,
  );

  it.each([
    ["to 7", 7, "saved | 350 | 168 | 168/168"],
    ["to 9: 8 stay the count", 9, "saved | 450 | 216 | 216/192"],
  ] as Array<[string, number, string]>)(
    "T-25 partly delivered, the office recorded 8 of 10 boxes, %s",
    async (_name, boxes, want) => {
      const s = await seed(BOX24);
      await officeCounted(8, "PARTIALLY_DELIVERED")(s);
      expect(await step(s, await page(boxes)(s))).toBe(want);
      const rows = await h.prisma.deliveryMutation.findMany({ where: { orderItemId: s.lineA } });
      expect(rows.reduce((n, r) => n + Number(r.quantityDelivered), 0)).toBe(
        Math.min(boxes, 8) * 24,
      );
    },
    90_000,
  );

  it("T-25 the office recorded 8 of 10 boxes, then marked Delivered: 7", async () => {
    const s = await seed(BOX24);
    await officeCounted(8, "DELIVERED")(s);
    expect(await step(s, await page(7)(s))).toBe("saved | 350 | 168 | 168/168");
  }, 90_000);

  it("T-25 set back, cut to 7, delivered again", async () => {
    const s = await seed(BOX24);
    await setBack(s);
    expect(await step(s, await page(7)(s))).toBe("saved | 350 | 168 | 168/168");
    await s.run(() => h.orders.changeStatus(s.orderId, { status: "DELIVERED" }, s.user()));
    expect(await figures(s)).toBe("| 350 | 168 | 168/168");
    expect(await step(s, await page(11)(s))).toBe("saved | 550 | 264 | 264/264");
  }, 90_000);

  // The line may not be corrected here: every save is master's own, and the next raise no longer takes goods twice.
  it.each([
    ["staff who are not admins", async () => undefined, "OPERATOR"],
    [
      "a return of 1 box recorded before (its pieces wait for a box size, as before)",
      oneBoxBack,
      undefined,
    ],
  ] as Array<[string, (s: Seeded) => Promise<unknown>, string | undefined]>)(
    "T-25 %s: 7, a refused 5, then 11",
    async (_name, shape, role) => {
      const s = await seed(BOX24);
      await shape(s);
      expect(await step(s, await page(7)(s, role), role)).toBe("saved | 350 | 240 | 168/240");
      expect(await step(s, await page(5)(s, role), role)).toBe(`${FLOOR} | 350 | 240 | 168/240`);
      expect(await step(s, await page(11)(s, role), role)).toBe("saved | 550 | 264 | 264/264");
    },
    90_000,
  );

  it("T-25 staff cut to 7, then an admin says what happened to the other 72 pieces", async () => {
    for (const [answer, want] of [
      [{ deliveredTo: 168 }, "saved | 350 | 168 | 168/168"],
      [{ customerHas: true }, "saved | 350 | 240 | 168/240"],
    ] as const) {
      const s = await seed(BOX24);
      await step(s, await page(7)(s, "OPERATOR"), "OPERATOR");
      const items = [{ id: s.lineA, ...answer, deliveredReason: "asked" }];
      expect(await step(s, items)).toBe(want);
    }
  }, 90_000);

  // The first count splits the line at today's size; the stock log still says what left, so the line stays shut for a cut.
  it.each([
    ["changed from 24 to 12", 24, 240, 252],
    ["set to 12", undefined, 10, 22],
  ] as Array<[string, number | undefined, number, number]>)(
    "T-25 the box size %s after the sale: 7, a refused 5, then 11, then a refused 7",
    async (_name, pack, sold, raised) => {
      const s = await seed({ pack });
      const start = 1000 - (await read(s)).shelf[0] - sold; // a product without a size starts at 100
      const off = (n: number) => start + n;
      await boxOf12Later(s);
      expect(await step(s, await page(7)(s))).toBe(`saved | 350 | ${off(sold)} | 84/120`);
      expect(await step(s, await page(5)(s))).toBe(`${FLOOR} | 350 | ${off(sold)} | 84/120`);
      expect(await step(s, await page(11)(s))).toBe(`saved | 550 | ${off(raised)} | 132/132`);
      expect(await step(s, await page(7)(s))).toBe(`${FLOOR} | 550 | ${off(raised)} | 132/132`);
    },
    90_000,
  );

  it("T-25 the box size changed from 24 to 12 while the page was open: saved as before", async () => {
    const s = await seed(BOX24);
    const opened = await page(7)(s);
    await boxOf12Later(s);
    expect(await step(s, opened)).toBe("saved | 350 | 240 | 84/120"); // master's figures for this save
  }, 90_000);

  it("T-22 a box size set after the sale: a price saves; more boxes are counted at today's size, as before", async () => {
    const s = await seed();
    await boxOf12Later(s);
    expect(await save(s, [{ id: s.lineA, action: "UPDATE", unitPrice: 45 }])).toBe("saved");
    expect(await read(s)).toEqual(after(450, "10/10/10", [90, 100, 100], {}, 0));
    expect(await save(s, await page(12)(s))).toBe("saved");
    expect(await read(s)).toMatchObject({ order: `DELIVERED ${DAY} 540`, shelf: [66, 100, 100] });
  }, 90_000);

  it("T-22 a box size set after the sale, 7 typed on the page: saved as before, no goods back", async () => {
    const s = await seed();
    await boxOf12Later(s);
    expect(await save(s, await page(7)(s))).toBe("saved");
    expect(await read(s)).toMatchObject({
      order: `DELIVERED ${DAY} 350`,
      shelf: [90, 100, 100],
      log: 0,
    });
  }, 90_000);

  it("T-22 a product with 12 per box since before the sale: 10 to 7 puts 36 back, then 7 to 5 another 24", async () => {
    const s = await seed({ pack: 12 });
    expect((await read(s)).shelf).toEqual([880, 100, 100]);
    expect(await save(s, await page(7)(s))).toBe("saved");
    expect(await read(s)).toEqual(after(350, "84/84/84", [916, 100, 100]));
    expect(await save(s, await page(5)(s))).toBe("saved");
    expect(await read(s)).toEqual(after(250, "60/60/60", [940, 100, 100], {}, 2));
  }, 90_000);

  // --- T-15, T-17: still refused, with the line's own reason, nothing written ----------------------------------------
  const END = "To take goods back, record a return once the order is marked delivered.";
  const BELOW =
    "This line's quantity can't be less than what was delivered. To take goods back, record a return.";
  const BOX_SIZE =
    "This item's box size may have changed since this sale, so it can't be lowered or taken off here. To take goods back, record a return.";
  const refusals: Array<{
    name: string;
    seed?: SeedOpts;
    shape?: (s: Seeded) => Promise<unknown>;
    role?: string;
    items?: (s: Seeded) => any[];
    code?: string;
    message: string | RegExp;
    page: string;
  }> = [
    {
      name: "a driver recorded it",
      shape: byDriver,
      message: `A driver delivered this item. ${END}`,
      page: "ROUTE",
    },
    {
      name: "T-17 its delivery run is closed",
      shape: closedRun,
      message: `A driver delivered this item. ${END}`,
      page: "ROUTE",
    },
    {
      name: "part billed",
      seed: { two: true },
      shape: partBilled,
      message: `Part of this order is billed on another invoice. ${END}`,
      page: "SPLIT_BILL",
    },
    {
      name: "a return on the order",
      shape: liveReturn,
      message:
        "An item on this order had a return. To take more goods back, record another return.",
      page: "RETURN",
    },
    {
      name: "T-17 billed at shipment, still with the carrier",
      shape: withCarrier,
      items: takeOff,
      message:
        "This order was billed when it shipped. It can be changed once it is marked delivered.",
      page: "SHIPMENT_BILLED",
    },
    {
      name: "written off",
      shape: (s) => money(s, 500, "WRITTEN_OFF"),
      message: /^Invoice INV-\S+ was written off, so this order is closed\./,
      page: "WRITTEN_OFF",
    },
    {
      name: "T-22 a box size set after the sale, a bare count (the API, never the page)",
      shape: boxOf12Later,
      message: BOX_SIZE,
      page: "BOX_SIZE",
    },
    {
      name: "T-22 a box size set after the sale, taken off",
      seed: { two: true },
      shape: boxOf12Later,
      items: takeOff,
      message: BOX_SIZE,
      page: "BOX_SIZE",
    },
    {
      name: "T-22 a sale from before the stock log",
      shape: (s) =>
        h.prisma.stockMovement.deleteMany({ where: { reference: `ORDER:${s.orderId}` } }),
      message: BOX_SIZE,
      page: "BOX_SIZE",
    },
    {
      name: "sold by a unit",
      shape: soldByCase,
      items: (s) => [{ id: s.lineA, qty: 7, unitLabel: "Case", correctDelivered: true }],
      message: BELOW,
      page: "UNIT",
    },
    {
      name: "staff who are not admins",
      role: "OPERATOR",
      message: `This line's quantity can't be less than what was delivered. Only an admin can correct a delivered line. ${END}`,
      page: "ROLE",
    },
    {
      name: "a credit memo on the line",
      shape: memoOn,
      code: "ORDER_EDIT_BELOW_CREDIT",
      message: /credit memo or return already covers/,
      page: "CORRECT",
    },
    {
      name: "a line typed on the invoice itself",
      shape: typedFee,
      code: "ORDER_INVOICES_NEED_REVIEW",
      message: /Make the change on the invoice itself\.$/,
      page: "CORRECT",
    },
    {
      name: "the only line taken off",
      items: takeOff,
      code: "ORDER_EDIT_EMPTIES_INVOICE",
      message: /To bill nothing for this order, void the invoice\.$/,
      page: "CORRECT",
    },
  ];

  it.each(refusals.map((r) => [r.name, r] as const))(
    "T-15 refused with its own reason: %s",
    async (_name, r) => {
      const s = await seed(r.seed);
      await r.shape?.(s);
      const before = await read(s);
      const page = await pageLines(s, r.role);
      expect(page.lockedReason ?? page.lineEditMode).toBe(r.page);
      const answer = await save(s, (r.items ?? lower)(s), {}, r.role);
      const [, code, message] = /^409 (\w+): ([^]*)$/.exec(answer) ?? [null, answer, ""];
      expect(code).toBe(r.code ?? "LINE_ALREADY_DELIVERED");
      if (typeof r.message === "string") expect(message).toBe(r.message);
      else expect(message).toMatch(r.message);
      expect(await read(s)).toEqual(before);
    },
    90_000,
  );

  it("T-15 without the flag (an open page, the API): a lower quantity is refused, nothing written", async () => {
    for (const shape of [undefined, byDriver, liveReturn]) {
      const s = await seed();
      await shape?.(s);
      const before = await read(s);
      expect(await save(s, [{ id: s.lineA, qty: 7 }])).toBe(`409 LINE_ALREADY_DELIVERED: ${BELOW}`);
      expect(await read(s)).toEqual(before);
    }
  }, 90_000);

  // --- T-11: a return in the same save -------------------------------------------------------------------------------
  const withReturn = (s: Seeded) => ({
    inlineReturn: {
      items: [{ productId: s.a, boxes: 0, pieces: 1, restock: true }],
      returnKey: `w3175-${s.orderId}`,
    },
  });
  it.each([
    ["more pieces", { qty: 12, correctDelivered: true }, 600, "12/12/12", 89],
    ["a new price", { qty: 10, unitPrice: 45 }, 450, "10/10/10", 91],
  ])(
    "T-11 %s and a return in one save, as before",
    async (_name, change, total, lines, shelf) => {
      const s = await seed();
      expect(await save(s, [{ id: s.lineA, ...change }], withReturn(s))).toBe("saved");
      expect(await read(s)).toMatchObject({
        order: `DELIVERED ${DAY} ${total}`,
        lines,
        shelf: [shelf, 100, 100],
        onHand: [shelf, 100, 100],
        log: 0,
      });
      expect(await h.prisma.return.count({ where: { tenantId: s.tenantId } })).toBe(1);
    },
    90_000,
  );
  it("a lower quantity and a return in one save: the change first, then the return", async () => {
    const s = await seed();
    const before = await read(s);
    expect(await save(s, lower(s), withReturn(s))).toBe(
      "409 LINE_ALREADY_DELIVERED: Save the delivered-item changes first, then add the return.",
    );
    expect(await read(s)).toEqual(before);
  }, 90_000);

  // --- T-18: a price sent without its quantity meets the same money checks as one sent with it (chair, 12-27) ---------
  const paid = (total: number) => async (s: Seeded) => {
    await pay(total)(s);
    await money(s, total, "PAID");
  };
  it.each([
    ["45 on a paid invoice", {}, paid(500), 45, false, "ORDER_EDIT_WOULD_OVERPAY"],
    [
      "60 over a credit limit of 500",
      {},
      (s: Seeded) =>
        h.prisma.customer.update({ where: { id: s.customerId }, data: { creditLimit: 500 } }),
      60,
      false,
      "CREDIT_LIMIT_EXCEEDED",
    ],
    [
      "45 beside more pieces, still below what was paid",
      { two: true },
      paid(550),
      45,
      true,
      "ORDER_EDIT_WOULD_OVERPAY",
    ],
  ] as Array<[string, SeedOpts, (s: Seeded) => Promise<unknown>, number, boolean, string]>)(
    "T-18 %s: refused with and without the quantity, nothing written",
    async (_name, opts, shape, unitPrice, moreOfB, code) => {
      const s = await seed(opts);
      await shape(s);
      const before = await read(s);
      for (const qty of [undefined, 10]) {
        const items = [
          { id: s.lineA, action: "UPDATE", unitPrice, ...(qty ? { qty } : {}) },
          ...(moreOfB ? [{ id: s.lineB, qty: 6 }] : []),
        ];
        expect({ qty, answer: await save(s, items) }).toEqual({
          qty,
          answer: expect.stringMatching(new RegExp(`^409 ${code}:`)),
        });
        expect(await read(s)).toEqual(before);
      }
    },
    90_000,
  );

  // --- T-19: a price sent without its quantity needs the same price right as one sent with it -------------------------
  it.each([
    ["an admin", "TENANT_ADMIN", []],
    ["staff who hold the pricing right", "OPERATOR", []],
    ["staff who are denied the pricing right", "OPERATOR", ["PRICING"]],
    ["a driver", "DRIVER", []],
  ])(
    "T-19 %s: the same answer with and without the quantity",
    async (_name, role, denied) => {
      const out: unknown[] = [];
      for (const qty of [undefined, 10]) {
        const s = await seed();
        await h.prisma.user.update({
          where: { id: s.user().sub },
          data: { deniedPermissionGroups: denied as any },
        });
        const items = [{ id: s.lineA, action: "UPDATE", unitPrice: 45, ...(qty ? { qty } : {}) }];
        const answer = await save(s, items, {}, role);
        out.push({ answer, state: await read(s) });
      }
      expect(out[0]).toEqual(out[1]);
    },
    90_000,
  );

  // --- T-20: the delivered count a save leaves; the page's lost-answer check (own-replay.ts) counts on these ------------
  const twelve = lineSays(12);
  const twelveCounted = async (s: Seeded) => {
    await twelve(s);
    await evidence(s);
  };
  it.each([
    ["12 with 10 delivered, a price", twelve, { unitPrice: 45 }, "12/12"],
    ["12 with 10 delivered, a note", twelve, { notes: "call first" }, "12/12"],
    ["12, the office recorded 10, a price", twelveCounted, { unitPrice: 45 }, "12/10"],
    ["12, the office recorded 10, a note", twelveCounted, { notes: "call first" }, "12/10"],
    ["12, the office recorded 10, to 13", twelveCounted, { qty: 13 }, "13/10"],
    ["10, the office recorded 10, to 12", (s) => evidence(s), { qty: 12 }, "12/10"],
  ] as Array<[string, (s: Seeded) => Promise<unknown>, { qty?: number }, string]>)(
    "T-20 %s",
    async (_name, shape, change, counts) => {
      const s = await seed();
      await shape(s);
      const flag = change.qty ? { correctDelivered: true } : {};
      expect(await save(s, [{ id: s.lineA, action: "UPDATE", ...change, ...flag }])).toBe("saved");
      const line = await h.prisma.orderItem.findUniqueOrThrow({ where: { id: s.lineA } });
      expect(`${Number(line.qty)}/${Number(line.deliveredQty)}`).toBe(counts);
    },
    90_000,
  );

  // --- T-17: a regulated line ----------------------------------------------------------------------------------------
  const ledgerNet = async (s: Seeded) =>
    (await h.prisma.regulatedSalesLedger.findMany({ where: { tenantId: s.tenantId } })).reduce(
      (n, r) => ({
        qty: n.qty + Number(r.qty),
        money: n.money + Number(r.netSales),
        bucket: r.periodBucket,
      }),
      { qty: 0, money: 0, bucket: "" },
    );
  it("T-17 a regulated line 10 to 7 in an open month: the ledger follows the invoice", async () => {
    const s = await seed({ regulated: true });
    expect(await ledgerNet(s)).toMatchObject({ qty: 10, money: 500 });
    expect(await save(s, lower(s))).toBe("saved");
    expect(await read(s)).toEqual(after(350, "7/7/7", [93, 100, 100]));
    expect(await ledgerNet(s)).toMatchObject({ qty: 7, money: 350 });
  }, 90_000);
  it("T-17 a regulated line in a filed month: refused with the reason, nothing written", async () => {
    const s = await seed({ regulated: true });
    const { bucket } = await ledgerNet(s);
    const [y, m] = bucket.split("-").map(Number);
    await h.prisma.regulatedFiling.create({
      data: {
        tenantId: s.tenantId,
        trackedCategoryId: s.categoryId,
        reportTemplate: "GENERIC",
        periodKey: bucket,
        periodStart: new Date(Date.UTC(y, m - 1, 1)),
        periodEnd: new Date(Date.UTC(y, m, 1)),
        status: "LOCKED",
        lockedAt: new Date(),
        rows: [],
      } as any,
    });
    const before = await read(s);
    expect(await save(s, lower(s))).toBe(
      `409 FILED_PERIOD_LOCKED: This change would move money in the ${bucket} period, which is filed and locked. Record a return or a credit memo instead (it books into the current period).`, // master's own words
    );
    expect(await read(s)).toEqual(before);
    expect(await ledgerNet(s)).toMatchObject({ qty: 10, money: 500 });
  }, 90_000);

  // --- T-14: the switch on -------------------------------------------------------------------------------------------
  const ledCases = [...opened, ...kept, ...priced].map((c) => [c.name, c] as const);
  it.each(ledCases)(
    "T-14 switch on: %s",
    async (_name, c) => {
      const s = await seed({ ...c.seed, led: true });
      await c.shape?.(s);
      const before = await read(s);
      const answer = await save(s, c.items(s));
      if (c.led === "refused") {
        expect(answer).toMatch(/^409 LINE_ALREADY_DELIVERED: A delivered line can't be changed/);
        expect(await read(s)).toEqual(before);
      } else
        expect({ answer, ...(await read(s)) }).toEqual({
          answer: "saved",
          ...c.want,
          log: c.led ?? c.want.log,
        });
    },
    90_000,
  );
});
