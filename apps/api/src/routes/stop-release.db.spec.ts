/**
 * W-2853: goods a driver didn't deliver go back in stock when the stop closes, end to end on real Postgres.
 *
 * The REAL route, order, invoice, return and inline-capture services run over one database; what they only notify
 * (mail, sockets, storage, commission) is a no-op. Every order is made by `OrdersService.create`, so its SALE row is the
 * one a live order writes. A case reads four figures: on hand, the net of the order's SALE rows, the live invoice total,
 * and the line as qty / delivered / released.
 *
 * SAFETY: throwaway `qa-w2853-<run>-<n>` tenants approved by assertTestTenant; afterAll deletes exactly those.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({
  compressDocument: jest.fn(),
  compressImage: jest.fn(),
}));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { Test } from "@nestjs/testing";
import { Pool } from "pg";
import { RoutesService } from "./routes.service";
import { OrdersService } from "../orders/orders.service";
import { PickupCompleteService } from "../orders/counter-sale/pickup-complete.service";
import { orderStockReference } from "../orders/order-stock";
import { productsUsedSinceReceipt } from "../inventory/po-use-since-receipt";
import { attachUndeliveredBilled, lowerReleaseToBilled } from "../orders/stop-release";
import { oversellReaderOffProvider } from "../orders/testing/policy-reader-provider";
import { InvoicesService } from "../invoices/invoices.service";
import { UpdateFromOrderService } from "../invoices/update-from-order";
import { ReturnsService } from "../returns/returns.service";
import { InlineReturnsService } from "../returns/inline-returns.service";
import { InlineReturnsQuoteService } from "../returns/inline-returns-quote.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { NumberingService } from "../import/numbering.service";
import { IdempotencyService } from "../common/idempotency.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const START = 200;
const PRICE = 10;

type LineSpec = {
  qty?: number;
  boxes?: number;
  pieces?: number;
  /** The product's pack. */
  pack?: number;
  /** Sell the product of an earlier line again (its index). */
  sameAs?: number;
  /** A box-unaware line: no split, no pack snapshot, no unit name (its qty is boxes). */
  bare?: boolean;
  tracked?: boolean;
};

describeDb("W-2853: undelivered goods go back in stock at the stop's close (real Postgres)", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let routes: RoutesService;
  let orders: OrdersService;
  let invoices: InvoicesService;
  let returns: ReturnsService;
  let inline: InlineReturnsService;
  let pool: Pool;
  const tenantIds: string[] = [];
  let seq = 0;

  /** A collaborator that only notifies or answers "no". */
  const quiet = () => {
    const answers: Record<string, unknown> = {
      hasFlag: false,
      can: false,
      isEnabled: false,
      getEffectiveMode: "unset",
      hasAddon: true,
      getAll: {},
      activeForCatalog: [],
      notify: [],
      checkAuthorized: { blocked: [] },
      checkLinesSellable: { outcome: "OFF", reasons: [] },
      getPolicy: { enabled: false },
    };
    const calls = new Map<string, jest.Mock>();
    return new Proxy(
      {},
      {
        get: (_t, prop) => {
          if (typeof prop === "symbol" || prop === "then" || prop.startsWith("on"))
            return undefined;
          if (!calls.has(prop))
            calls.set(prop, jest.fn().mockResolvedValue(prop in answers ? answers[prop] : null));
          return calls.get(prop);
        },
      },
    );
  };

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const module = await Test.createTestingModule({
      providers: [
        RoutesService,
        OrdersService,
        InvoicesService,
        ReturnsService,
        InlineReturnsService,
        InlineReturnsQuoteService,
        CreditNotesService,
        RegulatedLedgerService,
        NumberingService,
        IdempotencyService,
        oversellReaderOffProvider,
        { provide: PrismaService, useValue: prisma },
        { provide: TenantContextService, useValue: tenantCtx },
      ],
    })
      .useMocker(quiet)
      .compile();
    routes = module.get(RoutesService);
    orders = module.get(OrdersService);
    invoices = module.get(InvoicesService);
    returns = module.get(ReturnsService);
    inline = module.get(InlineReturnsService);
  }, 120_000);

  afterAll(async () => {
    const swallow = () => undefined; // best-effort: a failed cleanup never masks a result
    for (const tenantId of tenantIds) {
      const w = { where: { tenantId } };
      const db = prisma as any;
      for (const model of [
        "auditLog",
        "regulatedLedgerParkedReversal",
        "regulatedSalesLedger",
        "returnItem",
        "return",
        "orderCreditNote",
        "invoicePayment",
        "creditNoteItem",
        "creditNote",
        "deliveryMutation",
        "stockMovement",
        "invoiceItem",
        "invoice",
        "orderRevision",
        "orderItem",
        "order",
        "routeRunStop",
        "routeStop",
        "routeRun",
        "route",
        "driver",
        "product",
        "trackedCategory",
        "customer",
        "tenantConfig",
        "user",
      ]) {
        // eslint-disable-next-line no-await-in-loop
        await db[model].deleteMany(w).catch(swallow);
      }
      // eslint-disable-next-line no-await-in-loop
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
    await pool?.end();
  }, 120_000);

  /** One customer, one run on its way with one stop, and one order on it made by the real `create` (stock taken). */
  async function world(specs: LineSpec[]) {
    seq += 1;
    const slug = assertTestTenant(`qa-w2853-${RUN}-${seq}`, "stop-release.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `acme ${slug}` } })).id;
    tenantIds.push(tenantId);
    const user = (role: string) =>
      prisma.user.create({
        data: {
          email: `${role}-${slug}@example.invalid`,
          username: `${role}-${slug}`,
          role: role as any,
          tenantId,
        },
      });
    const [op, driverUser, custUser] = [
      await user("OPERATOR"),
      await user("DRIVER"),
      await user("CUSTOMER"),
    ];
    const driver = await prisma.driver.create({
      data: { userId: driverUser.id, tenantId } as any,
    });
    const customer = await prisma.customer.create({
      data: { userId: custUser.id, businessName: "acme store", contactName: "acme", tenantId },
    });
    const category = specs.some((s) => s.tracked)
      ? await prisma.trackedCategory.create({
          data: { name: "Tobacco", taxType: "NONE", tenantId },
        })
      : null;
    const productIds: string[] = [];
    for (const [i, s] of specs.entries()) {
      if (s.sameAs != null) {
        productIds.push(productIds[s.sameAs]);
        continue;
      }
      const p = await prisma.product.create({
        data: {
          name: `Olive Oil ${i}`,
          unit: "each",
          pricePerUnit: PRICE,
          currentStock: START,
          unitsPerBox: s.pack ?? null,
          trackedCategoryId: s.tracked ? category!.id : null,
          tenantId,
        },
      });
      productIds.push(p.id);
    }
    const staff = { sub: op.id, username: "op", role: "OPERATOR", tenantId } as never;
    const driverJwt = { sub: driverUser.id, username: "dr", role: "DRIVER", tenantId } as never;
    const as = <T>(fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);

    const route = await prisma.route.create({ data: { name: slug, tenantId } });
    const routeStop = await prisma.routeStop.create({
      data: { routeId: route.id, customerId: customer.id, stopNumber: 1, tenantId },
    });
    const run = await prisma.routeRun.create({
      data: {
        routeId: route.id,
        driverId: driver.id,
        status: "IN_PROGRESS",
        startedAt: new Date(),
        scheduledDate: new Date(),
        tenantId,
      },
    });
    const newStop = (n: number) =>
      prisma.routeRunStop.create({
        data: {
          routeRunId: run.id,
          routeStopId: routeStop.id,
          customerId: customer.id,
          stopNumber: n,
          status: "IN_PROGRESS",
          tenantId,
        },
      });
    const stop = await newStop(1);
    await newStop(2); // a second open stop, so closing the first never finishes the run

    const created: any = await as(() =>
      orders.create(
        {
          customerId: customer.id,
          items: specs.map((s, i) => ({
            productId: productIds[i],
            ...(s.boxes != null || s.pieces != null
              ? { boxes: s.boxes ?? 0, pieces: s.pieces ?? 0 }
              : { qty: s.qty }),
          })),
        } as never,
        staff,
      ),
    );
    const orderId: string = created.id;
    const lineRows = await prisma.orderItem.findMany({
      where: { orderId },
      orderBy: [{ position: "asc" }, { id: "asc" }],
    });
    for (const [i, s] of specs.entries())
      if (s.bare)
        await prisma.orderItem.update({
          where: { id: lineRows[i].id },
          data: { qty: s.qty, boxes: null, pieces: null, unitsPerBox: null, unitLabel: null },
        });
    const putOnStop = (stopId: string) =>
      prisma.order.update({
        where: { id: orderId },
        data: { status: "OUT_FOR_DELIVERY", routeRunId: run.id, routeRunStopId: stopId },
      });
    await putOnStop(stop.id);
    if ((await prisma.invoice.count({ where: { orderId } })) === 0)
      await as(() => invoices.createInvoiceFromOrder(orderId));

    const w = {
      tenantId,
      customerId: customer.id,
      orderId,
      lineIds: lineRows.map((l) => l.id),
      productIds,
      runId: run.id,
      stopId: stop.id,
      staff,
      driverJwt,
      driverUserId: driverUser.id,
      opId: op.id,
      as,
      newStop,
      putOnStop,
    };
    return w;
  }
  type World = Awaited<ReturnType<typeof world>>;

  const close = (w: World, delivered: number[], stopId = w.stopId, key?: string) =>
    w.as(() =>
      routes.completeWithPayment(
        w.runId,
        stopId,
        {
          deliveries: w.lineIds.map((id, i) => ({
            orderItemId: id,
            type: delivered[i] > 0 ? "DELIVERED" : "REFUSED",
            quantityDelivered: delivered[i],
          })),
          ...(key ? { idempotencyKey: key } : {}),
        } as never,
        w.staff,
      ),
    );
  const undo = (w: World) => w.as(() => routes.reopenStop(w.runId, w.stopId, w.staff));
  const setStatus = (w: World, status: string, reason?: string) =>
    w.as(() => orders.changeStatus(w.orderId, { status, reason } as never, w.staff));
  const takeOffRun = (w: World) =>
    prisma.order.update({
      where: { id: w.orderId },
      data: { routeRunId: null, routeRunStopId: null },
    });
  /** Staff "Complete at counter": the customer takes the goods away. */
  const handOver = (w: World) => {
    const storePickup = { get: async () => ({ methods: ["ROUTE", "PICKUP"], counter: "off" }) };
    const gateway = { emitRouteProgress: () => undefined };
    const counter = new (PickupCompleteService as any)(
      orders,
      invoices,
      prisma,
      storePickup,
      gateway,
    );
    return w.as(() => counter.complete(w.orderId, {}, w.staff, randomUUID()));
  };
  /** Refused at the stop, then sent out again by the office: nothing of it is on a stop now. */
  const refusedThenAgain = async (w: World) => {
    await close(w, [0]);
    expect((await read(w)).stock).toBe(200);
    await setStatus(w, "CONFIRMED");
    expect(await read(w)).toMatchObject({ stock: 190, lines: ["10/0/-"] });
  };
  const editLine = (w: World, qty: number, unitPrice?: number) =>
    w.as(() =>
      orders.updateOrderItems(
        w.orderId,
        { replaceAll: false, items: [{ id: w.lineIds[0], qty, unitPrice }] } as never,
        w.staff,
      ),
    );
  /** Someone else's stock change holds the product 6.5 s, past the one 5 s wait, while `act` runs. */
  const whileHeld = async (w: World, act: () => Promise<unknown>) => {
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query('SELECT id FROM "Product" WHERE id = $1 FOR UPDATE', [w.productIds[0]]);
      const acted = act();
      await new Promise((r) => setTimeout(r, 6_500));
      await holder.query("ROLLBACK");
      await acted;
    } finally {
      holder.release();
    }
  };
  const note = (w: World) =>
    w.as(() =>
      orders.updateOrderItems(
        w.orderId,
        { replaceAll: false, items: [{ id: w.lineIds[0], notes: "leave at the back" }] } as never,
        w.staff,
      ),
    );
  /** Staff "Record return" from the order's page: this order's goods first, credited to it. */
  const recordReturn = (w: World, pieces: number, by = w.staff, extra: object = {}) =>
    w.as(() =>
      inline.capture(
        {
          customerId: w.customerId,
          orderId: w.orderId,
          preferOrderId: w.orderId,
          returnKey: randomUUID(),
          reason: "CUSTOMER_REFUSED",
          items: [{ productId: w.productIds[0], boxes: 0, pieces }],
          ...extra,
        } as never,
        by,
      ),
    );
  /** The driver app's return of a stop's leftovers (POST /returns, a STANDARD return). */
  const driverReturn = (w: World, qty: number, role = "DRIVER", reason = "CUSTOMER_REFUSED") =>
    w.as(() =>
      returns.create(
        {
          orderId: w.orderId,
          reason,
          items: [{ productId: w.productIds[0], qty }],
        } as never,
        w.driverUserId,
        role,
      ),
    );
  const staffReturn = (w: World, qty: number) => driverReturn(w, qty, "OPERATOR");
  /** The office opens the order's draft invoice and saves it, with another count when one is given. */
  const saveDraft = async (w: World, qty?: number, unitPrice?: number) => {
    const inv = await prisma.invoice.findFirstOrThrow({
      where: { orderId: w.orderId, status: "DRAFT" },
      include: { items: true },
    });
    await w.as(() =>
      invoices.update(
        inv.id,
        {
          items: inv.items.map((i) => ({
            id: i.id,
            productId: i.productId,
            description: i.description,
            qty: qty ?? Number(i.qty),
            unitPrice: unitPrice ?? Number(i.unitPrice),
          })),
        } as never,
        w.staff,
      ),
    );
  };
  /** The invoice leaves the office. */
  const issue = (w: World) =>
    prisma.invoice.updateMany({
      where: { orderId: w.orderId, status: "DRAFT" },
      data: { status: "SENT" },
    });
  const voidAll = async (w: World) => {
    const live = { orderId: w.orderId, status: { not: "VOID" as const } };
    for (const { id } of await prisma.invoice.findMany({ where: live }))
      await w.as(() => invoices.voidInvoice(id, { reason: "billed again" } as never, w.staff));
  };
  /** The draft bills `qty` of the first line, and the release follows it. */
  const billByHand = async (w: World, qty: number) => {
    const { id } = await prisma.invoice.findFirstOrThrow({ where: { orderId: w.orderId } });
    await prisma.invoiceItem.deleteMany({ where: { invoiceId: id } });
    await prisma.invoiceItem.create({
      data: {
        invoiceId: id,
        orderItemId: w.lineIds[0],
        productId: w.productIds[0],
        description: "Olive Oil",
        qty,
        unitPrice: PRICE,
        subtotal: qty * PRICE,
        tenantId: w.tenantId,
      } as never,
    });
    await w.as(() =>
      prisma.tenantTransaction((tx: any) =>
        lowerReleaseToBilled(tx, w.orderId, { tenantId: w.tenantId }),
      ),
    );
  };
  /** "Split into invoice…" on the order's page: one draft of `qty` of the first line. */
  const split = (w: World, qty: number) =>
    w.as(() =>
      invoices.createPartialFromOrder(w.orderId, {
        items: [{ orderItemId: w.lineIds[0], qty }],
      } as never),
    );
  /** What the 4 undelivered pieces must read when an invoice the close leaves alone still charges them. */
  const chargedThenReturned = async (w: World) => {
    expect(await read(w)).toMatchObject({ stock: 190, billed: 100, lines: ["10/6/-"] });
    expect(await billedNote(w)).toEqual([4]);
    await recordReturn(w, 4);
    expect((await read(w)).stock).toBe(194);
    expect(await credits(w)).toBe(40);
    expect(await billedNote(w)).toEqual([undefined]);
  };
  /** A second, later sale of the same product to the same customer, delivered and billed. */
  async function secondSale(w: World) {
    const created: any = await w.as(() =>
      orders.create(
        {
          customerId: w.customerId,
          items: [{ productId: w.productIds[0], qty: 5 }],
          separate: true,
        } as never,
        w.staff,
      ),
    );
    // Its goods are not what a case measures: put the shelf back to what it was.
    const id = created.id as string;
    await prisma.order.update({ where: { id }, data: { status: "DELIVERED" } });
    await prisma.orderItem.updateMany({ where: { orderId: id }, data: { deliveredQty: 5 } });
    if ((await prisma.invoice.count({ where: { orderId: id } })) === 0)
      await w.as(() => invoices.createInvoiceFromOrder(id));
    await prisma.invoice.updateMany({ where: { orderId: id }, data: { status: "SENT" } });
    await prisma.product.update({
      where: { id: w.productIds[0] },
      data: { currentStock: { increment: 5 } },
    });
    return id;
  }

  const n = (v: unknown) => (v == null ? null : Number(v));
  /** What the office's order page reads per line for goods billed and not delivered. */
  async function billedNote(w: World) {
    const order: any = await prisma.order.findUniqueOrThrow({
      where: { id: w.orderId },
      include: { lineItems: true },
    });
    await attachUndeliveredBilled(prisma, order);
    return order.lineItems.map((l: any) => l.undeliveredBilledQty);
  }

  async function read(w: World) {
    const order = await prisma.order.findUniqueOrThrow({ where: { id: w.orderId } });
    const rows = await prisma.stockMovement.findMany({
      where: { reference: orderStockReference(w.orderId), type: "SALE" },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    const invs = await prisma.invoice.findMany({
      where: { orderId: w.orderId, status: { not: "VOID" } },
    });
    const lines = await prisma.orderItem.findMany({
      where: { orderId: w.orderId },
      orderBy: [{ position: "asc" }, { id: "asc" }],
    });
    const product = await prisma.product.findUniqueOrThrow({ where: { id: w.productIds[0] } });
    return {
      status: order.status as string,
      stock: Number(product.currentStock),
      sale: rows
        .filter((r) => r.productId === w.productIds[0])
        .reduce((s, r) => s + Number(r.quantity), 0),
      rows: rows.length,
      billed: invs.reduce((s, i) => s + Number(i.total), 0),
      lines: lines.map(
        (l) => `${n(l.qty)}/${n(l.deliveredQty)}/${n((l as any).releasedQty) ?? "-"}`,
      ),
    };
  }
  const credits = async (w: World) =>
    (await prisma.creditNote.findMany({ where: { tenantId: w.tenantId } })).reduce(
      (s, c) => s + Number((c as any).amount),
      0,
    );
  /** An order closed short before the column existed: today's close, the release taken back to null and its row undone. */
  async function closedBefore(w: World, delivered: number) {
    await close(w, [delivered]);
    const back = await prisma.stockMovement.findMany({
      where: { reference: orderStockReference(w.orderId), type: "SALE", quantity: { gt: 0 } },
    });
    await prisma.stockMovement.deleteMany({ where: { id: { in: back.map((r) => r.id) } } });
    await prisma.product.update({
      where: { id: w.productIds[0] },
      data: { currentStock: { decrement: back.reduce((s, r) => s + Number(r.quantity), 0) } },
    });
    if (back.length)
      await prisma.orderItem.updateMany({
        where: { orderId: w.orderId },
        data: { releasedQty: null } as never,
      });
  }

  it("1: 10 ordered, 6 delivered: the 4 go back (194), the draft bills 60.00", async () => {
    const w = await world([{ qty: 10 }]);
    expect(await read(w)).toMatchObject({ stock: 190, sale: -10, lines: ["10/0/-"] });
    await close(w, [6]);
    expect(await read(w)).toEqual({
      status: "DELIVERED",
      stock: 194,
      sale: -6,
      rows: 2,
      billed: 60,
      lines: ["10/6/4"],
    });
  });

  it("2: Undo takes the 4 out again (190, nothing released); closing with 10 stays 190 and bills 100.00", async () => {
    const w = await world([{ qty: 10 }]);
    await close(w, [6]);
    expect((await read(w)).stock).toBe(194);
    await undo(w);
    expect(await read(w)).toMatchObject({
      status: "CONFIRMED",
      stock: 190,
      sale: -10,
      lines: ["10/0/-"],
    });
    await prisma.routeRunStop.update({ where: { id: w.stopId }, data: { status: "IN_PROGRESS" } });
    await close(w, [10]);
    expect(await read(w)).toMatchObject({
      status: "DELIVERED",
      stock: 190,
      sale: -10,
      billed: 100,
      lines: ["10/10/-"],
    });
  });

  it("2b: goods that come back and go out again use up no receipt posted in between (a PO edit stays allowed)", async () => {
    const w = await world([{ qty: 10 }]);
    await close(w, [6]);
    const now = new Date();
    const receipt = { productId: w.productIds[0], effectiveAt: now, createdAt: now };
    await undo(w);
    expect(await read(w)).toMatchObject({ stock: 190, rows: 3 });
    expect(await productsUsedSinceReceipt(prisma as never, [receipt])).toEqual([]);
    await editLine(w, 12); // a real sale after the receipt still counts
    expect(await productsUsedSinceReceipt(prisma as never, [receipt])).toEqual(w.productIds);
  });

  it("3: refused in full: 200; Deliver again: 190; delivered in full on the next stop: 190", async () => {
    const w = await world([{ qty: 10 }]);
    await close(w, [0]);
    expect(await read(w)).toMatchObject({
      status: "REFUSED",
      stock: 200,
      sale: 0,
      lines: ["10/0/10"],
    });
    await setStatus(w, "CONFIRMED");
    expect(await read(w)).toMatchObject({ status: "CONFIRMED", stock: 190, lines: ["10/0/-"] });
    const next = await w.newStop(3);
    await w.putOnStop(next.id);
    await close(w, [10], next.id);
    expect(await read(w)).toMatchObject({ status: "DELIVERED", stock: 190, lines: ["10/10/-"] });
  });

  it("4: the same close sent twice puts the 4 back once", async () => {
    const w = await world([{ qty: 10 }]);
    const key = randomUUID();
    await close(w, [6], w.stopId, key);
    await close(w, [6], w.stopId, key);
    expect(await read(w)).toMatchObject({ stock: 194, sale: -6, rows: 2 });
  });

  it("5: billed on a SENT invoice: nothing goes back at the close; Record return of the 4 gives the stock and 40.00", async () => {
    const w = await world([{ qty: 10 }]);
    await secondSale(w);
    await issue(w);
    await close(w, [6]);
    expect(await read(w)).toMatchObject({ stock: 190, billed: 100, lines: ["10/6/-"] });
    expect(await billedNote(w)).toEqual([4]); // the order page: "4 not delivered, already billed"
    await recordReturn(w, 4);
    expect((await read(w)).stock).toBe(194);
    expect(await credits(w)).toBe(40);
    expect(await billedNote(w)).toEqual([undefined]);
  });

  it("6: the draft saved after the close, then Undo, then a cancel: everything is back (200)", async () => {
    const w = await world([{ qty: 10 }]);
    await close(w, [6]);
    await saveDraft(w);
    expect(await read(w)).toMatchObject({ stock: 194, lines: ["6/6/-"] });
    await undo(w);
    expect(await read(w)).toMatchObject({ stock: 194, lines: ["6/0/-"] });
    await setStatus(w, "CANCELLED");
    expect(await read(w)).toMatchObject({ status: "CANCELLED", stock: 200, sale: 0 });
  });

  it("7: after the close a note moves nothing (194), 10 to 12 takes 2 (192), 10 to 8 to 10 ends at 192", async () => {
    const a = await world([{ qty: 10 }]);
    await close(a, [6]);
    await note(a);
    expect((await read(a)).stock).toBe(194);
    await editLine(a, 12);
    expect(await read(a)).toMatchObject({ stock: 192, lines: ["12/6/4"] });
    const b = await world([{ qty: 10 }]);
    await close(b, [6]);
    await editLine(b, 8);
    expect(await read(b)).toMatchObject({ stock: 194, lines: ["8/6/2"] });
    await editLine(b, 10);
    expect(await read(b)).toMatchObject({ stock: 192, lines: ["10/6/2"] });
  });

  it("8: the driver app's return of the 4 is accepted and changes nothing: 194, no credit, no return row", async () => {
    const w = await world([{ qty: 10 }]);
    await close(w, [6]);
    for (let tap = 0; tap < 2; tap++)
      expect(await driverReturn(w, 4)).toMatchObject({
        id: null,
        items: [],
        message: "Already back in stock.",
        alreadyBackInStock: [{ productId: w.productIds[0], qty: 4 }],
      });
    expect((await read(w)).stock).toBe(194);
    expect(await credits(w)).toBe(0);
    expect(await prisma.return.count({ where: { tenantId: w.tenantId } })).toBe(0);
  });

  it("8b: the driver sends 5: the 4 are back already, the fifth is a real return", async () => {
    const w = await world([{ qty: 10 }]);
    await close(w, [6]);
    const ret: any = await driverReturn(w, 5);
    expect(ret.items.map((i: any) => Number(i.qty))).toEqual([1]);
    expect(ret.alreadyBackInStock).toEqual([{ productId: w.productIds[0], qty: 4 }]);
    expect((await read(w)).stock).toBe(194); // the one piece waits for the office, as on master
  });

  it("8c: the office records all 10: the 6 come back and credit 60.00, the 4 add nothing (200)", async () => {
    const w = await world([{ qty: 10 }]);
    await close(w, [6]);
    await issue(w);
    await recordReturn(w, 10);
    expect((await read(w)).stock).toBe(200);
    expect(await credits(w)).toBe(60);
  });

  it("8d: a return of everything on a refused order is accepted and adds nothing twice (200)", async () => {
    const w = await world([{ qty: 10 }]);
    await close(w, [0]);
    const ret: any = await staffReturn(w, 10);
    expect(ret).toMatchObject({ id: null, message: "Already back in stock." });
    expect(await read(w)).toMatchObject({ stock: 200 });
    expect(await credits(w)).toBe(0);
  });

  it("8e: the office's own form, 10 on the short order: 6 real, 4 already back", async () => {
    const w = await world([{ qty: 10 }]);
    await close(w, [6]);
    const ret: any = await staffReturn(w, 10);
    expect(ret.items.map((i: any) => Number(i.qty))).toEqual([6]);
    expect(ret.alreadyBackInStock).toEqual([{ productId: w.productIds[0], qty: 4 }]);
  });

  const DAMAGED_MESSAGE = "Marked as damaged and taken out of stock.";
  const writeOffs = (w: World) =>
    prisma.stockMovement.findMany({
      where: { tenantId: w.tenantId, type: "ADJUSTMENT" },
      select: { quantity: true, reason: true, reference: true },
    });

  it("16: the driver returns the 4 as Damaged: 190, one DAMAGED row on the order, no credit", async () => {
    const w = await world([{ qty: 10 }]);
    await close(w, [6]);
    expect((await read(w)).stock).toBe(194);
    const now = new Date(); // a receipt posted between the close and the return: broken goods use none of it up
    const receipt = { productId: w.productIds[0], effectiveAt: now, createdAt: now };
    const ret: any = await driverReturn(w, 4, "DRIVER", "DAMAGED");
    expect((await read(w)).stock).toBe(190);
    expect(await productsUsedSinceReceipt(prisma as never, [receipt])).toEqual([]);
    expect(ret).toMatchObject({ id: null, message: DAMAGED_MESSAGE });
    expect((await writeOffs(w)).map((m) => ({ ...m, quantity: Number(m.quantity) }))).toEqual([
      { quantity: -4, reason: "DAMAGED", reference: `ORDER:${w.orderId}` },
    ]);
    expect(await credits(w)).toBe(0);
  });

  it("17: the same damaged return again, from the driver and from the office's Record return: still 190", async () => {
    const w = await world([{ qty: 10 }]);
    await close(w, [6]);
    await driverReturn(w, 4, "DRIVER", "DAMAGED");
    await driverReturn(w, 4, "DRIVER", "QUALITY_ISSUE");
    expect((await read(w)).stock).toBe(190);
    await issue(w);
    await recordReturn(w, 10, w.staff, { reason: "DAMAGED" });
    expect((await read(w)).stock).toBe(190);
    expect(await writeOffs(w)).toHaveLength(1);
  });

  it("18: damaged, then Undo, then all 10 delivered: 186 (4 broken, 10 delivered)", async () => {
    const w = await world([{ qty: 10 }]);
    await close(w, [6]);
    await driverReturn(w, 4, "DRIVER", "DAMAGED");
    await undo(w);
    expect((await read(w)).stock).toBe(186);
    await close(w, [10]);
    expect(await read(w)).toMatchObject({ stock: 186, billed: 100, lines: ["10/10/-"] });
  });

  it("19: the office records all 10 as Damaged: 190 and 60.00", async () => {
    const w = await world([{ qty: 10 }]);
    await close(w, [6]);
    await issue(w);
    const got: any = await recordReturn(w, 10, w.staff, { reason: "DAMAGED" });
    expect((await read(w)).stock).toBe(190);
    expect(await credits(w)).toBe(60);
    expect(got.message).toBe(DAMAGED_MESSAGE);
  });

  it("20: the office's own form, 10 as Damaged: 6 real on the request, 4 taken out (190); a boxed line in pieces", async () => {
    const w = await world([{ qty: 10 }]);
    await close(w, [6]);
    const ret: any = await driverReturn(w, 10, "OPERATOR", "DAMAGED");
    expect(ret.items.map((i: any) => Number(i.qty))).toEqual([6]);
    expect(ret.message).toBe(DAMAGED_MESSAGE);
    expect((await read(w)).stock).toBe(190);

    const bare = await world([{ qty: 3, pack: 12, bare: true }]);
    await close(bare, [2]);
    expect((await read(bare)).stock).toBe(176);
    await driverReturn(bare, 1, "DRIVER", "DAMAGED");
    expect((await read(bare)).stock).toBe(164);
  });

  it("21: a buyer's own damaged claim takes nothing out of stock (194)", async () => {
    const w = await world([{ qty: 10 }]);
    await close(w, [6]);
    const { userId } = await prisma.customer.findUniqueOrThrow({ where: { id: w.customerId } });
    const buyer = userId ?? w.driverUserId;
    if (!userId)
      await prisma.customer.update({ where: { id: w.customerId }, data: { userId: buyer } });
    await w.as(() =>
      returns.create(
        {
          orderId: w.orderId,
          reason: "DAMAGED",
          items: [{ productId: w.productIds[0], qty: 10 }],
        } as never,
        buyer,
        "CUSTOMER",
      ),
    );
    expect((await read(w)).stock).toBe(194);
  });

  it("22: damaged, but the person ticks it back into stock: every piece stays sellable (200)", async () => {
    const w = await world([{ qty: 10 }]);
    await close(w, [6]);
    await issue(w);
    const items = [{ productId: w.productIds[0], boxes: 0, pieces: 10, restock: true }];
    await recordReturn(w, 10, w.staff, { reason: "DAMAGED", items });
    expect(await writeOffs(w)).toEqual([]);
    expect((await read(w)).stock).toBe(200);
  });

  it("23: refused, Deliver again, Mark as Delivered: the customer has the 10 (190)", async () => {
    const w = await world([{ qty: 10 }]);
    await refusedThenAgain(w);
    await setStatus(w, "OUT_FOR_DELIVERY");
    await setStatus(w, "DELIVERED");
    expect(await read(w)).toMatchObject({ status: "DELIVERED", stock: 190, sale: -10 });
  });

  it("24: refused, Deliver again, handed over at the counter: 190 and 100.00, and no note to record a return", async () => {
    const w = await world([{ qty: 10 }]);
    await refusedThenAgain(w);
    await handOver(w);
    expect(await read(w)).toMatchObject({ status: "DELIVERED", stock: 190, billed: 100 });
    expect(await billedNote(w)).toEqual([undefined]);
  });

  it("25: short, moved back, marked delivered on the same stop: 194 as after the close, and the answer says so", async () => {
    const w = await world([{ qty: 10 }]);
    await close(w, [6]);
    // The office can't move an order back while its stop is done (ORDER_ROUTE_STOP_COMPLETED), so the stop is opened by hand.
    const stop = (status: "IN_PROGRESS" | "COMPLETED") =>
      prisma.routeRunStop.update({ where: { id: w.stopId }, data: { status } });
    await stop("IN_PROGRESS");
    await setStatus(w, "CONFIRMED", "customer called");
    expect(await read(w)).toMatchObject({ stock: 190, lines: ["10/6/-"] });
    await setStatus(w, "OUT_FOR_DELIVERY");
    await stop("COMPLETED");
    const done: any = await setStatus(w, "DELIVERED");
    expect(await read(w)).toMatchObject({ stock: 194, lines: ["10/6/4"] });
    expect(done.routeHeldLines).toEqual([
      { lineId: w.lineIds[0], delivered: 6, qty: 10, released: 4 },
    ]);
  });

  it("26: short, taken off the run, moved back, marked delivered: nothing comes back twice", async () => {
    const w = await world([{ qty: 10 }]);
    await close(w, [6]);
    await takeOffRun(w);
    await note(w);
    expect(await read(w)).toMatchObject({ stock: 194, lines: ["10/6/4"] });
    await setStatus(w, "CONFIRMED", "customer called");
    expect(await read(w)).toMatchObject({ stock: 190, lines: ["10/6/-"] });
    await setStatus(w, "OUT_FOR_DELIVERY");
    await setStatus(w, "DELIVERED");
    expect(await read(w)).toMatchObject({ stock: 190, sale: -10, lines: ["10/6/-"] });
  });

  it("27: a product held past one wait: the move back waits again and saves", async () => {
    const w = await world([{ qty: 10 }]);
    await close(w, [6]);
    await takeOffRun(w);
    await whileHeld(w, () => setStatus(w, "CONFIRMED", "customer called"));
    expect(await read(w)).toMatchObject({ status: "CONFIRMED", stock: 190 });
  }, 60_000);

  it("9: the customer hands back 2 of the 6: 196 and 20.00, and never more than the 6", async () => {
    const w = await world([{ qty: 10 }]);
    await secondSale(w);
    await close(w, [6]);
    await issue(w);
    await recordReturn(w, 2);
    expect((await read(w)).stock).toBe(196);
    expect(await credits(w)).toBe(20);
  });

  it("10: a boxed line with loose pieces, and a bare boxed line, go back in pieces of their own pack", async () => {
    const boxed = await world([{ boxes: 2, pieces: 6, pack: 12 }]);
    expect(await read(boxed)).toMatchObject({ stock: 170, lines: ["30/0/-"] });
    await close(boxed, [20]);
    expect(await read(boxed)).toMatchObject({ stock: 180, sale: -20, lines: ["30/20/10"] });
    await undo(boxed);
    expect(await read(boxed)).toMatchObject({ stock: 170, lines: ["30/0/-"] });

    const bare = await world([{ qty: 3, pack: 12, bare: true }]);
    const taken = await read(bare);
    expect(taken).toMatchObject({ stock: 164, sale: -36, lines: ["3/0/-"] });
    await close(bare, [2]);
    expect(await read(bare)).toMatchObject({ stock: 176, sale: -24, lines: ["3/2/1"] });
    await undo(bare);
    expect(await read(bare)).toMatchObject({ stock: 164, lines: ["3/0/-"] });
  });

  it("11: one product on two lines: each line keeps its own count, one row for the product", async () => {
    const w = await world([{ qty: 10 }, { qty: 5, sameAs: 0 }]);
    expect(await read(w)).toMatchObject({ stock: 185, sale: -15 });
    const before = (await read(w)).rows;
    await close(w, [6, 0]);
    expect(await read(w)).toMatchObject({
      stock: 194,
      sale: -6,
      rows: before + 1,
      lines: ["10/6/4", "5/0/5"],
    });
  });

  it("12: the product held longer than the wait: the coded 503, and nothing is written", async () => {
    const w = await world([{ qty: 10 }]);
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query('SELECT id FROM "Product" WHERE id = $1 FOR UPDATE', [w.productIds[0]]);
      const err: any = await close(w, [6]).catch((e: unknown) => e);
      expect(err?.status).toBe(503);
      expect(err?.response?.code).toBe("LOCK_UNAVAILABLE");
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    expect(await read(w)).toMatchObject({
      status: "OUT_FOR_DELIVERY",
      stock: 190,
      rows: 1,
      lines: ["10/0/-"],
    });
    expect(await prisma.deliveryMutation.count({ where: { tenantId: w.tenantId } })).toBe(0);
    expect((await prisma.routeRunStop.findUniqueOrThrow({ where: { id: w.stopId } })).status).toBe(
      "IN_PROGRESS",
    );
  }, 60_000);

  it("13: an order closed short before this shipped keeps master's figures: note, Undo and cancel, return", async () => {
    const a = await world([{ qty: 10 }]);
    await closedBefore(a, 6);
    expect(await read(a)).toMatchObject({ stock: 190, lines: ["10/6/-"] });
    await note(a);
    expect(await read(a)).toMatchObject({ stock: 190, lines: ["10/6/-"] });
    await undo(a);
    expect(await read(a)).toMatchObject({ stock: 190, lines: ["10/0/-"] });
    await setStatus(a, "CANCELLED");
    expect((await read(a)).stock).toBe(200);

    const b = await world([{ qty: 10 }]);
    await closedBefore(b, 6);
    await driverReturn(b, 4); // today's way back for the 4: taken, still pending
    expect(await read(b)).toMatchObject({ stock: 190, lines: ["10/6/-"] });
  });

  it("14: a tracked product: the tax ledger reads as it does today, and the 4 go back", async () => {
    const w = await world([{ qty: 10, tracked: true }]);
    await close(w, [6]);
    const ledger = await prisma.regulatedSalesLedger.findMany({
      where: { tenantId: w.tenantId },
      orderBy: { createdAt: "asc" },
    });
    // The stop's invoice restates the sale it booked: 10 sold, 10 reversed, 6 sold. The release books nothing here.
    expect(ledger.map((r) => [r.entryType, Number(r.unitBasisQty)])).toEqual([
      ["SALE", 10],
      ["REVERSAL", -10],
      ["SALE", 6],
    ]);
    expect(await read(w)).toMatchObject({ stock: 194, billed: 60, lines: ["10/6/4"] });
  });

  it("15: split over two drafts of one line (5 + 5): the close leaves both, so the 4 stay billed and out", async () => {
    const w = await world([{ qty: 10 }]);
    await voidAll(w);
    await split(w, 5);
    await split(w, 5);
    await close(w, [6]);
    await chargedThenReturned(w);
  });

  it("28: sent for 4, a draft for the other 6: billed 100.00, so nothing goes back before the return", async () => {
    const w = await world([{ qty: 10 }]);
    await voidAll(w);
    await split(w, 4);
    await issue(w);
    await split(w, 6);
    await close(w, [6]);
    await chargedThenReturned(w);
  });

  it("29: a draft whose line names no order line isn't restated either", async () => {
    const w = await world([{ qty: 10 }]);
    await prisma.invoiceItem.updateMany({
      where: { invoice: { orderId: w.orderId } },
      data: { orderItemId: null },
    });
    await close(w, [6]);
    await chargedThenReturned(w);
  });

  it("30: the bare close restates no invoice, so what its draft charges stays out", async () => {
    const w = await world([{ qty: 10 }]);
    const deliveries = [{ orderItemId: w.lineIds[0], type: "DELIVERED", quantityDelivered: 6 }];
    await w.as(() => routes.completeStop(w.runId, w.stopId, { deliveries } as never, w.staff));
    await chargedThenReturned(w);
  });

  it.each([
    [10, 190, "10/6/-", 4],
    [8, 192, "8/6/-", 2],
    [12, 188, "12/6/-", 6],
  ])(
    "31: the draft raised from 6 to %i after the close: %i, and a return of everything ends at 200",
    async (qty, stock, line, noted) => {
      const w = await world([{ qty: 10 }]);
      await close(w, [6]);
      await saveDraft(w, qty);
      expect(await read(w)).toMatchObject({ stock, billed: qty * PRICE, lines: [line] });
      expect(await billedNote(w)).toEqual([noted]);
      await saveDraft(w, qty); // the same save again moves nothing
      expect((await read(w)).stock).toBe(stock);
      await issue(w);
      await recordReturn(w, qty);
      expect((await read(w)).stock).toBe(200);
      expect(await credits(w)).toBe(qty * PRICE);
    },
  );

  it("36: an order edit that restates the invoice at the ordered count: the 4 come out again", async () => {
    const w = await world([{ qty: 10 }]);
    await close(w, [6]);
    await w.as(() => invoices.resyncOrderInvoicesForEdit(w.orderId));
    await chargedThenReturned(w);
  });

  it("37: the raised line next to one refused in full: only the billed pieces come out again", async () => {
    const w = await world([{ qty: 10 }, { qty: 5 }]);
    await close(w, [6, 0]);
    expect(await read(w)).toMatchObject({ stock: 194, billed: 60, lines: ["10/6/4", "5/0/5"] });
    await saveDraft(w, 10);
    expect(await read(w)).toMatchObject({ stock: 190, billed: 100 });
    const other = await prisma.product.findUniqueOrThrow({ where: { id: w.productIds[1] } });
    expect(Number(other.currentStock)).toBe(200);
  });

  it("32: raised to 10 by mistake and set back to 6: the 4 stay out until a return says they came back", async () => {
    const w = await world([{ qty: 10 }]);
    await close(w, [6]);
    await saveDraft(w, 10);
    await saveDraft(w, 6);
    expect(await read(w)).toMatchObject({ stock: 190, billed: 60 });
  });

  it("33: a voided invoice for all 10 brought back after the close: the 4 are billed again, so they come out", async () => {
    const w = await world([{ qty: 10 }]);
    const old = await prisma.invoice.findFirstOrThrow({ where: { orderId: w.orderId } });
    await voidAll(w);
    await close(w, [6]);
    expect(await read(w)).toMatchObject({ stock: 194, billed: 60 });
    await voidAll(w);
    await w.as(() => invoices.unvoidInvoice(old.id, w.staff, { reason: "wrong one" } as never));
    await chargedThenReturned(w);
  });

  it("34: billing the rest after a release never bills more than was delivered", async () => {
    const w = await world([{ qty: 10 }]);
    await voidAll(w);
    await split(w, 4);
    await issue(w);
    await close(w, [6]);
    await w.as(() => invoices.createInvoiceFromOrder(w.orderId));
    expect(await read(w)).toMatchObject({ stock: 194, billed: 60, lines: ["10/6/4"] });
    await expect(split(w, 1)).rejects.toThrow(/exceeds remaining 0/);
  });

  it("35: the order's own line raised after the close: its draft still bills the 6 delivered, so the 4 stay back", async () => {
    const w = await world([{ qty: 10 }]);
    await close(w, [6]);
    await editLine(w, 12);
    expect(await read(w)).toMatchObject({ stock: 192, billed: 60, lines: ["12/6/4"] });
  });

  it.each<[string, (w: World) => Promise<unknown>, number, number, string]>([
    ["a note", (w) => note(w), 190, 100, "10/0/-"],
    ["a new price", (w) => editLine(w, 10, 8), 190, 80, "10/0/-"],
    ["10 raised to 12", (w) => editLine(w, 12), 188, 120, "12/0/-"],
    ["10 cut to 8", (w) => editLine(w, 8), 192, 80, "8/0/-"],
  ])(
    "38: refused, then %s in Edit Items bills the goods again: they are out, and a return brings them back once",
    async (_name, edit, stock, billed, line) => {
      const w = await world([{ qty: 10 }]);
      await close(w, [0]);
      expect(await read(w)).toMatchObject({ stock: 200, billed: 0, lines: ["10/0/10"] });
      await edit(w);
      expect(await read(w)).toMatchObject({ stock, billed, lines: [line] });
      await issue(w);
      await recordReturn(w, 200 - stock);
      expect((await read(w)).stock).toBe(200);
      expect(await credits(w)).toBe(billed);
    },
  );

  /** The order billed on two drafts, one per category. */
  const onTwoDrafts = async () => {
    const w = await world([{ qty: 10 }, { qty: 5, tracked: true }]);
    await prisma.trackedCategory.updateMany({
      where: { tenantId: w.tenantId },
      data: { invoiceTreatment: "SEPARATE_INVOICE" },
    });
    await voidAll(w);
    await w.as(() => invoices.createInvoiceFromOrder(w.orderId));
    const live = { orderId: w.orderId, status: "DRAFT" as const };
    expect(await prisma.invoice.count({ where: live })).toBe(2);
    return w;
  };

  it("39: refused on two drafts, then a note: neither draft bills again, so the goods stay back", async () => {
    const w = await onTwoDrafts();
    await close(w, [0, 0]);
    await note(w);
    expect(await read(w)).toMatchObject({ stock: 200, billed: 0, lines: ["10/0/10", "5/0/5"] });
    await recordReturn(w, 10);
    expect((await read(w)).stock).toBe(200);
    expect(await credits(w)).toBe(0);
  });

  it("40: two drafts that do bill goods counted as back: the split's rebuild takes them out again", async () => {
    const w = await onTwoDrafts();
    // no screen leads here today: the count and its row are written by hand
    await prisma.orderItem.update({ where: { id: w.lineIds[0] }, data: { releasedQty: 10 } });
    await prisma.product.update({ where: { id: w.productIds[0] }, data: { currentStock: 200 } });
    await w.as(() => invoices.reconcileOrderDraftInvoice(w.orderId, { basis: "order" }));
    expect(await read(w)).toMatchObject({ stock: 190, billed: 150, lines: ["10/0/-", "5/0/-"] });
  });

  it("41: refused, its draft billed again while another stock change holds the product: saved, stock 190", async () => {
    const w = await world([{ qty: 10 }]);
    await close(w, [0]);
    // the step after an edit has saved: its own transaction waits here
    await whileHeld(w, () =>
      w.as(() => invoices.reconcileOrderDraftInvoice(w.orderId, { basis: "order" })),
    );
    expect(await read(w)).toMatchObject({ stock: 190, billed: 100, lines: ["10/0/-"] });
  }, 60_000);

  it("42: an invoice brought back from void while another stock change holds the product: saved, stock 190", async () => {
    const w = await world([{ qty: 10 }]);
    await issue(w);
    const { id } = await prisma.invoice.findFirstOrThrow({ where: { orderId: w.orderId } });
    await voidAll(w);
    await close(w, [6]);
    const before = await read(w);
    expect(before).toMatchObject({ stock: 194, lines: ["10/6/4"] });
    if (before.billed > 0) await voidAll(w); // the close billed the 6 by itself
    await whileHeld(w, () => w.as(() => invoices.unvoidInvoice(id, w.staff)));
    expect(await read(w)).toMatchObject({ stock: 190, billed: 100, lines: ["10/6/-"] });
  }, 60_000);

  it("43: refused, its draft voided, then Generate invoice: nothing is billed, so the 10 stay back", async () => {
    const w = await world([{ qty: 10 }]);
    await close(w, [0]);
    await voidAll(w);
    await w.as(() => invoices.createInvoiceFromOrder(w.orderId)).catch((e: Error) => e);
    expect(await read(w)).toMatchObject({ stock: 200, billed: 0, lines: ["10/0/10"] });
  });

  it("44: refused, then Update from order on its draft: billed again, so they are out, and a return brings them back once", async () => {
    const w = await world([{ qty: 10 }]);
    await close(w, [0]);
    const draft = () => prisma.invoice.findFirstOrThrow({ where: { orderId: w.orderId } });
    const { id, updatedAt } = await draft();
    const fromOrder = new UpdateFromOrderService(prisma, invoices);
    const p: any = await w.as(() => fromOrder.preview(id));
    expect(await read(w)).toMatchObject({ stock: 200, billed: 0, lines: ["10/0/10"] });
    await whileHeld(w, () =>
      w.as(() =>
        fromOrder.apply(
          id,
          {
            choices: {},
            expectedUpdatedAt: updatedAt.toISOString(),
            expectedNewTotal: p.newInvoiceTotal,
            expectedOrderTotal: p.orderTotalAfter,
          } as never,
          w.opId,
        ),
      ),
    );
    expect(await read(w)).toMatchObject({ stock: 190, billed: 100, lines: ["10/0/-"] });
    await issue(w);
    await recordReturn(w, 10);
    expect((await read(w)).stock).toBe(200);
    expect(await credits(w)).toBe(100);
  }, 60_000);

  const fee = (w: World) =>
    w.as(() =>
      orders.updateOrderItems(
        w.orderId,
        { replaceAll: false, items: [], shippingFee: 5 } as never,
        w.staff,
      ),
    );

  it.each<[string, (w: World) => Promise<unknown>, number]>([
    ["a note", note, 100],
    ["a new price", (w) => editLine(w, 10, 8), 80],
    ["a shipping fee", fee, 105],
  ])(
    "45: refused, all 10 sent back as Damaged, then %s: the broken 10 are out once (190)",
    async (_name, edit, billed) => {
      const refusedAndBroken = async () => {
        const w = await world([{ qty: 10 }]);
        await close(w, [0]);
        await driverReturn(w, 10, "DRIVER", "DAMAGED");
        expect((await read(w)).stock).toBe(190);
        await edit(w);
        expect(await read(w)).toMatchObject({ stock: 190, billed, lines: ["10/0/-"] });
        await edit(w);
        expect((await read(w)).stock).toBe(190);
        return w;
      };
      const voided = await refusedAndBroken();
      await voidAll(voided);
      expect((await read(voided)).stock).toBe(190);

      const returned = await refusedAndBroken();
      await issue(returned);
      await recordReturn(returned, 10, returned.staff, { reason: "DAMAGED" });
      expect((await read(returned)).stock).toBe(190);
      expect(await writeOffs(returned)).toHaveLength(1);
    },
  );

  /** Refused, 3 of the 10 broken, then a note bills all 10 again: 7 more leave the shelf. */
  const threeBrokenThenNote = async () => {
    const w = await world([{ qty: 10 }]);
    await close(w, [0]);
    await driverReturn(w, 3, "DRIVER", "DAMAGED");
    expect((await read(w)).stock).toBe(197);
    await note(w);
    await note(w);
    expect(await read(w)).toMatchObject({ stock: 190, lines: ["10/0/-"] });
    return w;
  };

  it("46: 3 of 10 damaged, a note, then all 10 returned at once or in parts: 197, the 3 stay broken", async () => {
    const w = await threeBrokenThenNote();
    await issue(w);
    await recordReturn(w, 10);
    expect((await read(w)).stock).toBe(197);
    expect(await credits(w)).toBe(100);

    const parts = await threeBrokenThenNote();
    await issue(parts);
    await recordReturn(parts, 2);
    expect((await read(parts)).stock).toBe(190);
    await recordReturn(parts, 8);
    expect((await read(parts)).stock).toBe(197);
  });

  it("47: 3 of 10 damaged, a note, then Undo or Deliver again: 10 good ones go out (187)", async () => {
    const undone = await threeBrokenThenNote();
    await undo(undone);
    expect((await read(undone)).stock).toBe(187);
    await close(undone, [10]);
    expect(await read(undone)).toMatchObject({ stock: 187, billed: 100, lines: ["10/10/-"] });

    const again = await threeBrokenThenNote();
    await setStatus(again, "CONFIRMED");
    expect((await read(again)).stock).toBe(187);
  });

  it("48: 3 of 10 damaged, then Undo or Deliver again with no edit between: the full 10 go out (187)", async () => {
    for (const back of [undo, (w: World) => setStatus(w, "CONFIRMED")]) {
      const w = await world([{ qty: 10 }]);
      await close(w, [0]);
      await driverReturn(w, 3, "DRIVER", "DAMAGED");
      await back(w);
      expect(await read(w)).toMatchObject({ stock: 187, lines: ["10/0/-"] });
    }
  });

  it("49: one product on two lines, 6 and 4, 7 damaged, then a note: 3 more leave (190), and a return of 10 ends at 193", async () => {
    const w = await world([{ qty: 6 }, { qty: 4, sameAs: 0 }]);
    await close(w, [0, 0]);
    await driverReturn(w, 7, "DRIVER", "DAMAGED");
    expect((await read(w)).stock).toBe(193);
    await note(w);
    expect(await read(w)).toMatchObject({ stock: 190, lines: ["6/0/-", "4/0/-"] });
    await issue(w);
    await recordReturn(w, 10);
    expect((await read(w)).stock).toBe(193);
  });

  it("50: 3 of 10 damaged, billed again for 4 and then for all 10: the 3 are left out once (190)", async () => {
    const w = await world([{ qty: 10 }]);
    await close(w, [0]);
    await driverReturn(w, 3, "DRIVER", "DAMAGED");
    await billByHand(w, 4);
    expect(await read(w)).toMatchObject({ stock: 196, lines: ["10/0/6"] });
    await billByHand(w, 10);
    expect(await read(w)).toMatchObject({ stock: 190, lines: ["10/0/-"] });
  });

  it("51: only a new price on the draft while a bulk stock change holds the product: saved without waiting", async () => {
    const w = await world([{ qty: 10 }]);
    await close(w, [6]);
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query('SELECT id FROM "Product" WHERE id = $1 FOR UPDATE', [w.productIds[0]]);
      await saveDraft(w, 6, 8);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    expect(await read(w)).toMatchObject({ stock: 194, billed: 48, lines: ["10/6/4"] });
  }, 60_000);
});
