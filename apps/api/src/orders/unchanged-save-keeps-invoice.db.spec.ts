/**
 * W-3187 (P1), real Postgres, real InvoicesService and OrdersService: saving an open order with nothing changed leaves its
 * sent invoice, its lines and everything outside the database as they were. Anything a person typed, or any change in
 * money, takes today's way (the invoice goes back to draft).
 * Throwaway `qa-w3187-<run>-<n>` tenants (`assertTestTenant`), acme dummy data.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { BuyerController, makePseudoUser } from "../buyer/buyer.controller";
import { describeDb } from "../common/testing/db-spec";
import { warmLockPool } from "../common/testing/warm-lock-pool";
import { buildInvoiceLedHarness } from "../invoices/correction/testing/invoice-led-db-harness";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
type Opts = {
  invoice?: "SENT" | "VIEWED" | "OVERDUE" | "PAID";
  order?: "PENDING" | "CONFIRMED";
  lines?: ("A" | "B")[];
  note?: string;
  switchOn?: boolean;
};

describeDb("W-3187: an unchanged save keeps the sent invoice", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  let n = 0;
  const sent: string[] = [];
  const tenants: string[] = [];

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    await warmLockPool("order-merge", 2);
    const record = (name: string) =>
      new Proxy(
        {},
        {
          get: (_t, p) =>
            typeof p === "symbol" || p === "then"
              ? undefined
              : (..._a: unknown[]) => {
                  sent.push(`${name}.${p}`);
                  return Promise.resolve();
                },
        },
      );
    h.orders.gateway = record("gateway");
    h.orders.notifications = record("notifications");
    h.orders.messaging = record("messaging");
  }, 120_000);

  afterAll(async () => {
    const p = h.prisma as any;
    for (const tenantId of tenants) {
      const w = { where: { tenantId } };
      const del = (...models: string[]) =>
        models.reduce(
          (run, m) => run.then(() => p[m].deleteMany(w).catch(() => undefined)),
          Promise.resolve(),
        );
      await del("auditLog", "stockMovement", "invoicePayment", "invoiceItem", "invoice");
      await del("orderRevision", "orderItem", "order", "routeRunStop", "routeRun", "routeStop");
      await del("route", "driver", "customer", "product", "systemConfig", "user");
      await p.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
    }
    await h?.prisma.$disconnect();
  }, 120_000);

  async function seed(o: Opts = {}) {
    const p = h.prisma;
    const slug = assertTestTenant(`qa-w3187-${RUN}-${++n}`, "unchanged-save-keeps-invoice.db.spec");
    const tenantId = (await p.tenant.create({ data: { slug, name: `w3187 ${slug}` } })).id;
    tenants.push(tenantId);
    if (o.switchOn) h.switchOn.add(tenantId);
    const user = async (tag: string, role: string) =>
      (
        await p.user.create({
          data: {
            email: `${tag}-${slug}@example.invalid`,
            username: `${tag}-${slug}`,
            role: role as never,
            tenantId,
          },
        })
      ).id;
    const who = (sub: string, role: string) =>
      ({
        sub,
        username: role,
        role,
        status: "ACTIVE",
        forcePasswordChange: false,
        tenantId,
        tenantSlug: slug,
      }) as any;
    const operator = who(await user("op", "OPERATOR"), "OPERATOR");
    const buyerId = await user("buyer", "CUSTOMER");
    const customer = await p.customer.create({
      data: { userId: buyerId, businessName: "Acme Buyer", contactName: "Tester", tenantId },
    });
    const product = async (tag: string, price: number) =>
      (
        await p.product.create({
          data: {
            name: `${tag} ${slug}`,
            unit: "ea",
            pricePerUnit: price,
            currentStock: 100,
            tenantId,
          },
        })
      ).id;
    const ids = { A: await product("A", 5), B: await product("B", 7) };
    const qtys = { A: 10, B: 4 };
    const lines = o.lines ?? ["A", "B"];
    const order = await p.order.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderNumber: `ORD-${slug}`,
        status: o.order ?? "PENDING",
        subtotal: 0,
        total: 0,
      },
    });
    const tid = <T>(fn: () => Promise<T>) => h.tenantCtx.run(tenantId, fn);
    // Priming save: the stored lines and totals are exactly what the save path itself writes.
    await tid(() =>
      h.orders.updateOrderItems(
        order.id,
        { replaceAll: true, items: lines.map((l, i) => ({ productId: ids[l], qty: qtys[l] + i })) },
        operator,
      ),
    );
    await p.order.update({ where: { id: order.id }, data: { status: o.order ?? "PENDING" } });
    if (o.note)
      await p.orderItem.updateMany({
        where: { orderId: order.id, productId: ids[lines[0]] },
        data: { notes: o.note },
      });
    const s = {
      tenantId,
      slug,
      operator,
      buyerId,
      customer,
      ids,
      orderId: order.id,
      tid,
      user,
      who,
    };
    await tid(async () => {
      await h.bookSale(
        tenantId,
        order.id,
        (await p.orderItem.findMany({ where: { orderId: order.id } })).map((l) => ({
          productId: l.productId!,
          qty: Number(l.qty),
        })),
      );
    });
    return s;
  }
  type S = Awaited<ReturnType<typeof seed>>;

  /** Bills the order, sends the invoice and dresses it as `status`. Called after any seed tweak of the lines. */
  async function bill(s: S, status: NonNullable<Opts["invoice"]> = "SENT") {
    await s.tid(async () => {
      await h.invoicesService.createInvoiceFromOrder(s.orderId);
      const inv = await h.prisma.invoice.findFirstOrThrow({ where: { orderId: s.orderId } });
      await h.invoicesService.send(inv.id);
      await h.prisma.invoice.update({
        where: { id: inv.id },
        data: {
          status,
          viewedAt: status === "VIEWED" ? new Date("2026-01-02T00:00:00Z") : null,
          pdfUrl: "https://example.invalid/i.pdf",
          internalNotes: "kept note",
        },
      });
    });
    sent.length = 0;
    return s;
  }
  const make = async (o: Opts = {}) => bill(await seed(o), o.invoice);

  const orderLines = (s: S) =>
    h.prisma.orderItem.findMany({
      where: { orderId: s.orderId, status: { not: "CANCELLED" } },
      orderBy: { qty: "desc" },
    });

  async function snap(s: S) {
    const where = { orderId: s.orderId };
    const invoices = await h.prisma.invoice.findMany({ where, include: { items: true } });
    const order = await h.prisma.order.findUniqueOrThrow({
      where: { id: s.orderId },
      include: { lineItems: true },
    });
    return {
      invoices: invoices.map((i) => ({
        status: i.status,
        sentAt: i.sentAt?.toISOString() ?? null,
        viewedAt: i.viewedAt?.toISOString() ?? null,
        pdfUrl: i.pdfUrl,
        internalNotes: i.internalNotes?.replace(/\[.*?—/, "[date —") ?? null,
        links: i.items.map((x) => `${x.orderItemId} x${Number(x.qty)}`).sort(),
      })),
      order: `${order.status} total ${Number(order.total)} notes ${order.notes ?? "-"}`,
      lines: order.lineItems
        .map((l) => `${l.id} x${Number(l.qty)} inv ${Number(l.invoicedQty)} ${l.notes ?? "-"}`)
        .sort(),
      revisions: await h.prisma.orderRevision.count({ where }),
      stockRows: await h.prisma.stockMovement.count({ where: { tenantId: s.tenantId } }),
    };
  }

  /** The buyer page's own body (lib/buyer-edit-payload.ts), through the buyer controller (it sends the "edited" mail). */
  async function buyerSave(s: S, change: (items: any[]) => any[] = (i) => i, extra = {}) {
    const items = change(
      (await orderLines(s)).map((l) => ({
        productId: l.productId!,
        qty: Number(l.qty),
        orderItemId: l.id,
      })),
    );
    const rev = await h.prisma.orderRevision.aggregate({
      where: { orderId: s.orderId },
      _max: { revisionNumber: true },
    });
    const controller: any = Object.assign(Object.create(BuyerController.prototype), {
      prisma: h.prisma,
      ordersService: h.orders,
      staffOrderEmail: {
        notifyBuyerOrderEdited: async () => void sent.push("mail.buyerOrderEdited"),
      },
    });
    const ctx = {
      userId: s.buyerId,
      tenantId: s.tenantId,
      tenantSlug: s.slug,
      customerId: s.customer.id,
    };
    expect(makePseudoUser(ctx).role).toBe("CUSTOMER");
    return s.tid(() =>
      controller.updateOrderItems(
        s.orderId,
        {
          items,
          namesLines: true,
          expectedRevisionNumber: rev._max.revisionNumber ?? 0,
          ...extra,
        },
        ctx,
      ),
    );
  }

  const staffSave = (s: S, dto: Record<string, unknown>) =>
    s.tid(() => h.orders.updateOrderItems(s.orderId, dto as any, s.operator));

  async function driverSave(s: S) {
    const p = h.prisma;
    const tenantId = s.tenantId;
    const userId = await s.user("driver", "DRIVER");
    const driver = await p.driver.create({ data: { userId, tenantId } });
    const route = await p.route.create({ data: { name: "R", tenantId } });
    const routeStop = await p.routeStop.create({
      data: { routeId: route.id, stopNumber: 1, tenantId },
    });
    const run = await p.routeRun.create({
      data: {
        routeId: route.id,
        driverId: driver.id,
        status: "IN_PROGRESS",
        scheduledDate: new Date(),
        tenantId,
      },
    });
    const stop = await p.routeRunStop.create({
      data: { routeRunId: run.id, routeStopId: routeStop.id, stopNumber: 1, tenantId },
    });
    await p.order.update({
      where: { id: s.orderId },
      data: { routeRunId: run.id, routeRunStopId: stop.id },
    });
    const items = (await orderLines(s)).map((l) => ({
      productId: l.productId!,
      qty: Number(l.qty),
    }));
    return () =>
      s.tid(() => h.orders.updateOrderItems(s.orderId, { items }, s.who(userId, "DRIVER")));
  }

  /** Runs the save and prints what moved, so the red run is a table. */
  async function judged(name: string, s: S, save: () => Promise<unknown>) {
    const before = await snap(s);
    sent.length = 0;
    let answer = "ok";
    try {
      await save();
    } catch (e: any) {
      answer = `${e.getStatus?.() ?? "ERR"} ${e.getResponse?.()?.code ?? e.message}`;
    }
    const after = await snap(s);
    const i = after.invoices[0];
    const keptLines = after.lines.filter((l) => before.lines.includes(l)).length;
    const keptLinks = i.links.filter((l) => before.invoices[0].links.includes(l)).length;
    process.stdout.write(
      `ROW | ${name} | ${answer} | invoice ${i.status} | sentAt ${i.sentAt ? "kept" : "null"} | pdf ${i.pdfUrl ? "kept" : "null"}` +
        ` | lines same ${keptLines}/${before.lines.length} | links same ${keptLinks}/${before.invoices[0].links.length}` +
        ` | revisions +${after.revisions - before.revisions} | stock rows +${after.stockRows - before.stockRows}` +
        ` | sent ${[...new Set(sent)].join(",") || "-"} | ${after.order}\n`,
    );
    return { before, after, answer };
  }
  async function unchanged(name: string, s: S, save: () => Promise<unknown>) {
    const r = await judged(name, s, save);
    expect(r.answer).toBe("ok");
    expect(r.after).toEqual(r.before);
    expect(sent).toEqual([]);
  }

  it.each(["SENT", "VIEWED", "OVERDUE"] as const)(
    "%s: the customer saves with nothing changed",
    async (invoice) => {
      const s = await make({ invoice });
      await unchanged(`buyer ${invoice}`, s, () => buyerSave(s));
    },
    90_000,
  );

  it("the driver sends the full list unchanged", async () => {
    const s = await make();
    const save = await driverSave(s);
    await unchanged("driver full list", s, save);
  }, 90_000);

  it("staff replace the whole list unchanged, with the confirmation", async () => {
    const s = await make();
    const items = (await orderLines(s)).map((l) => ({
      productId: l.productId,
      qty: Number(l.qty),
    }));
    await unchanged("staff full list + ack", s, () =>
      staffSave(s, { replaceAll: true, items, ackSentRevert: true }),
    );
  }, 90_000);

  it("staff send the same quantities by line id, with the confirmation", async () => {
    const s = await make();
    const items = (await orderLines(s)).map((l) => ({ id: l.id, qty: Number(l.qty) }));
    await unchanged("staff by id + ack", s, () =>
      staffSave(s, { replaceAll: false, items, ackSentRevert: true }),
    );
  }, 90_000);

  it.each([
    ["invoice switch on", { switchOn: true }],
    ["two lines of one product", { lines: ["A", "A"] }],
    ["a line with a note, none sent", { note: "leave at the back" }],
    ["CONFIRMED order", { order: "CONFIRMED" }],
  ] as [string, Opts][])(
    "%s: stays as it is",
    async (name, o) => {
      const s = await make(o);
      await unchanged(name, s, () => buyerSave(s));
    },
    90_000,
  );

  it("two unchanged saves at once", async () => {
    const s = await make();
    await unchanged("two at once", s, () => Promise.all([buyerSave(s), buyerSave(s)]));
  }, 90_000);

  // ── Controls: a real change, or something a person typed, takes today's way ──

  async function draft(name: string, s: S, save: () => Promise<unknown>) {
    const r = await judged(`control: ${name}`, s, save);
    expect(r.answer).toBe("ok");
    expect(r.after.invoices[0].status).toBe("DRAFT");
    return r;
  }

  it.each([
    ["quantity +1", (i: any[]) => i.map((x, k) => (k ? x : { ...x, qty: x.qty + 1 }))],
    ["a line removed", (i: any[]) => i.slice(0, 1)],
  ])(
    "control: %s",
    async (name, change) => {
      const s = await make();
      await draft(name, s, () => buyerSave(s, change));
    },
    90_000,
  );

  it("control: a line added", async () => {
    const s = await make({ lines: ["A"] });
    await draft("a line added", s, () =>
      buyerSave(s, (i) => [...i, { productId: s.ids.B, qty: 1 }]),
    );
  }, 90_000);

  it("control: the promotion ended", async () => {
    const s = await seed();
    const [line] = await orderLines(s);
    await h.prisma.orderItem.update({
      where: { id: line.id },
      data: { priceType: "PROMO", originalPrice: line.unitPrice, unitPrice: 4, subtotal: 40 },
    });
    await h.prisma.order.update({ where: { id: s.orderId }, data: { subtotal: 68, total: 68 } });
    await bill(s);
    await draft("promotion ended", s, () => buyerSave(s));
  }, 90_000);

  it("control: the tax rate changed", async () => {
    const s = await make();
    const keep = h.orders.systemConfig;
    h.orders.systemConfig = {
      get: async (k: string) => (/tax/i.test(k) ? "10" : null),
      getAll: async () => ({}),
    };
    try {
      const r = await draft("tax rate", s, () => buyerSave(s));
      expect(r.after.order).not.toBe(r.before.order);
    } finally {
      h.orders.systemConfig = keep;
    }
  }, 90_000);

  it("control: a fee", async () => {
    const s = await make();
    const items = (await orderLines(s)).map((l) => ({ id: l.id, qty: Number(l.qty) }));
    await draft("fee", s, () =>
      staffSave(s, { replaceAll: false, items, shippingFee: 9, ackSentRevert: true }),
    );
  }, 90_000);

  it("control: a line note sent", async () => {
    const s = await make();
    const items = (await orderLines(s)).map((l) => ({
      id: l.id,
      qty: Number(l.qty),
      notes: "ring",
    }));
    const r = await draft("line note", s, () =>
      staffSave(s, { replaceAll: false, items, ackSentRevert: true }),
    );
    expect(r.after.lines.every((l) => l.endsWith("ring"))).toBe(true);
  }, 90_000);

  it("control: only a new order note", async () => {
    const s = await make();
    const r = await draft("order note only", s, () =>
      staffSave(s, { replaceAll: false, items: [], orderNotes: "gate 4", ackSentRevert: true }),
    );
    expect(r.after.order).toContain("gate 4");
  }, 90_000);

  it("control: the unchanged list plus a new order note", async () => {
    const s = await make();
    const r = await draft("lines + order note", s, () =>
      buyerSave(s, (i) => i, { orderNotes: "gate 4" }),
    );
    expect(r.after.order).toContain("gate 4");
  }, 90_000);

  it("staff without the confirmation are still asked, nothing written", async () => {
    const s = await make();
    const items = (await orderLines(s)).map((l) => ({ id: l.id, qty: Number(l.qty) }));
    const r = await judged("control: staff no ack", s, () =>
      staffSave(s, { replaceAll: false, items }),
    );
    expect(r.answer).toBe("409 ORDER_EDIT_REVERTS_SENT_INVOICE");
    expect(r.after).toEqual(r.before);
  }, 90_000);

  it("a paid invoice is still 400, nothing written", async () => {
    const s = await make({ invoice: "PAID" });
    const r = await judged("control: paid", s, () => buyerSave(s));
    expect(r.answer).toBe("400 ORDER_EDIT_INVOICE_HAS_PAYMENTS");
    expect(r.after).toEqual(r.before);
  }, 90_000);
});
