/** W-3647: every save of a sale keeps each line's own discount, on the invoice and on its order. Real Postgres. */
jest.mock("../invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));
import { randomUUID } from "crypto";
import { computeLineSubtotal, roundMoney } from "@routeflow/pricing";
import { describeDb } from "../../common/testing/db-spec";
import { withLineDiscounts } from "../../orders/line-discounts";
import { latestEditRevisionNumber } from "../../orders/order-revisions";
import { UpdateFromOrderService } from "../update-from-order";
import { InvoiceSaleEditor } from "./invoice-line-to-order-edit";
import { buildInvoiceLedHarness, deleteTestTenants } from "./testing/invoice-led-db-harness";

/** W-3647: a sale whose lines hold discounts, saved from every door on real Postgres. */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");
const RUN = randomUUID().slice(0, 8);
let seq = 0;

/** A line: quantity, price, its discount; `line`/`product` are more columns of the rows. */
interface Line {
  qty: number;
  price: number;
  less: number;
  line?: Record<string, unknown>;
  product?: Record<string, unknown>;
}
type Who = "TENANT_ADMIN" | "DRIVER" | "CUSTOMER";
/** Delivered and sent (made by the real sale), an undelivered order with its draft, or one not billed yet. */
type State = "SENT" | "UNDELIVERED" | "NO_BILL";
interface Opt {
  lines?: Line[];
  /** The order's own discount. */
  off?: number;
  taxRate?: string;
  walkIn?: boolean;
  /** Money on the invoice: [amount, status]. */
  paid?: [number, string?];
  /** NO_BILL: nothing records what the lines' amounts lack. */
  unrecorded?: boolean;
}
const A: Line = { qty: 10, price: 20, less: 10 };
const B: Line = { qty: 5, price: 10, less: 5 };
const ONE = { lines: [A] };

async function lineDiscountWorlds() {
  let taxRate: string | null = null;
  const created: string[] = [];
  const h: any = await buildInvoiceLedHarness();
  const config = {
    get: async (key: string) => (key === "settings.taxRate" ? taxRate : null),
    getAll: async () => ({}),
    set: async () => undefined,
  };
  h.orders.systemConfig = config;
  h.invoicesService.systemConfig = config;
  // the invoice page before delivery: open for every business here
  const inner = h.orders.featureConfig;
  const featureConfig = {
    getEffectiveMode: async (t: string, key: string) =>
      key === "invoice_edit_before_delivery" ? "on" : inner.getEffectiveMode(t, key),
  };
  h.orders.featureConfig = featureConfig;
  h.invoicesService.featureConfig = featureConfig;
  new InvoiceSaleEditor(h.prisma, h.invoicesService, h.orders, featureConfig as any).onModuleInit();
  h.orders.fromOrder = new UpdateFromOrderService(h.prisma, h.invoicesService);
  const close = async () => {
    await deleteTestTenants(h.prisma, created);
    await h.prisma.$disconnect();
  };

  async function world(state: State, o: Opt = {}) {
    const p = h.prisma;
    const spec = o.lines ?? [A, B];
    taxRate = o.taxRate ?? null;
    const slug = assertTestTenant(`qa-w3647-${RUN}-${++seq}`, "line-discount-kept.db.spec.ts");
    const tenantId = (await p.tenant.create({ data: { slug, name: slug } })).id;
    created.push(tenantId);
    h.switchOn.add(tenantId);
    if (o.taxRate)
      await p.systemConfig.create({
        data: { tenantId, key: "settings.taxRate", value: o.taxRate },
      });
    await p.systemConfig.create({
      data: { tenantId, key: "invoices.correctIssued", value: "true" },
    });
    await p.tenantFeatureConfig.create({
      data: {
        tenantId,
        featureKey: "invoice_edit_before_delivery",
        mode: "on",
        reason: "test",
      },
    });
    const users: any = {};
    for (const role of ["TENANT_ADMIN", "DRIVER", "CUSTOMER"]) {
      const name = `${role.toLowerCase()}-${slug}`;
      const data = { email: `${name}@example.invalid`, username: name, role, tenantId };
      users[role] = {
        sub: (await p.user.create({ data })).id,
        username: name,
        role,
        status: "ACTIVE",
        forcePasswordChange: false,
        tenantId,
        tenantSlug: slug,
      };
    }
    const admin = users.TENANT_ADMIN;
    const customer = await p.customer.create({
      data: {
        userId: users.CUSTOMER.sub,
        businessName: "Acme",
        contactName: "T",
        tenantId,
        isWalkIn: !!o.walkIn,
      },
    });
    const run = (fn: () => Promise<any>) => h.tenantCtx.run(tenantId, fn);
    const products: any[] = [];
    for (const [i, l] of spec.entries())
      products.push(
        await p.product.create({
          data: {
            name: "ABC"[i],
            unit: "ea",
            pricePerUnit: l.price,
            currentStock: 500,
            tenantId,
            ...l.product,
          },
        }),
      );
    const nameOf = (r: any) => products.find((x) => x.id === r.productId)?.name ?? "new";

    const inv = () =>
      p.invoice.findFirstOrThrow({
        where: { tenantId, status: { not: "VOID" } },
        orderBy: { createdAt: "asc" },
        include: { items: true, payments: true },
      });
    const order = () =>
      p.order.findFirstOrThrow({
        where: { tenantId },
        include: { lineItems: { where: { status: { not: "CANCELLED" } } } },
      });
    /** What the invoice page sends: the stored lines, `change` on the named one. */
    const body = async (change: Record<string, any> = {}, header = {}) => {
      const s = await inv();
      const own = !h.switchOn.has(tenantId); // the draft's own page sends its box, in full; a sale's sends none
      const rows = await withLineDiscounts(p, s.orderId, s.items as any[]);
      return {
        expectedUpdatedAt: s.updatedAt.toISOString(),
        ...(s.status === "DRAFT"
          ? { expectedOrderRevisionNumber: await latestEditRevisionNumber(p, s.orderId) }
          : {}),
        items: rows.map((r: any) => ({
          id: r.id,
          productId: r.productId,
          description: r.description,
          qty: r.unitLabel ? r.boxes : Number(r.qty),
          ...(r.unitLabel ? { unitLabel: r.unitLabel } : {}),
          ...(r.boxes != null && !r.unitLabel ? { boxes: r.boxes, pieces: r.pieces ?? 0 } : {}),
          ...(r.promoFreeUnits ? { promoFreeUnits: r.promoFreeUnits } : {}),
          unitPrice: Number(r.unitPrice),
          discount: Number((own ? r.lineDiscount : null) ?? r.discount),
          taxRate: Number(r.taxRate),
          notes: r.notes,
          ...change[nameOf(r)],
        })),
        ...header,
      };
    };
    const save = async (change?: any, header?: any) => {
      const dto = await body(change, header);
      const { id } = await inv();
      return run(() => h.invoicesService.update(id, dto, admin));
    };
    const preview = async (change?: any, header?: any) => {
      const dto = await body(change, header);
      const { id } = await inv();
      const r: any = await run(() => h.invoicesService.previewEdit(id, dto, admin));
      return { after: r.totalAfter, refuse: r.wouldRefuse };
    };
    /** An edit on the order page, which always sends the quantity beside a price. */
    const edit = async (change: Record<string, any>, who: Who = "TENANT_ADMIN", more = {}) => {
      const o = await order();
      const items = o.lineItems.flatMap((l: any) =>
        change[nameOf(l)] ? [{ id: l.id, qty: Number(l.qty), ...change[nameOf(l)] }] : [],
      );
      return run(() =>
        h.orders.updateOrderItems(o.id, { items, ackSentRevert: true, ...more }, users[who]),
      );
    };
    /** A full list, as the customer's page and the staff builder send it. */
    const list = async (qty: Record<string, number>, who: Who, prices = {} as any) => {
      const o = await order();
      const buyer = who === "CUSTOMER"; // the customer's page names its lines
      const items = o.lineItems.map((l: any) => ({
        ...(buyer ? { orderItemId: l.id } : {}),
        productId: l.productId,
        qty: qty[nameOf(l)] ?? Number(l.qty),
        ...(buyer ? {} : { unitPrice: prices[nameOf(l)] ?? Number(l.unitPrice) }),
      }));
      const dto = {
        items,
        ...(buyer ? { namesLines: true } : { replaceAll: true, ackSentRevert: true }),
      };
      const opts = buyer ? { buyerLineIds: true } : undefined;
      return run(() => h.orders.updateOrderItems(o.id, dto, users[who], opts));
    };
    const line = (r: any) =>
      `${nameOf(r)} ${Number(r.qty)}x${Number(r.unitPrice)}` +
      `${r.discount != null ? ` less ${Number(r.discount)}` : ""} = ${Number(r.subtotal)}`;
    /** Every live invoice, oldest first: its total and its line of A. */
    const bills = async () =>
      (
        await p.invoice.findMany({
          where: { tenantId, status: { not: "VOID" } },
          orderBy: { createdAt: "asc" },
          include: { items: true },
        })
      ).map((i: any) =>
        i.items
          .filter((r: any) => nameOf(r) === "A")
          .map(line)
          .join(),
      );
    /** Bills this many of A on a draft of its own. */
    const part = async (qty: number) => {
      const o = await order();
      const { id } = o.lineItems.find((l: any) => nameOf(l) === "A");
      return run(() =>
        h.invoicesService.createPartialFromOrder(o.id, { items: [{ orderItemId: id, qty }] }),
      );
    };
    const show = async () => {
      const [i, o] = [await inv(), await order()];
      const credits = await p.advancePayment.findMany({ where: { tenantId } });
      // on every order: a line's amount is its own figures less its discount, never below 0, or the order's discount took it
      for (const l of o.lineItems as any[]) {
        const n = (v: unknown) => (v == null ? null : Number(v));
        const [qty, unitPrice, freeUnits] = [l.qty, l.unitPrice, l.promoFreeUnits].map(Number);
        const pack = { boxes: n(l.boxes), pieces: n(l.pieces), unitsPerBox: n(l.unitsPerBox) };
        const own = computeLineSubtotal({ qty, unitPrice, freeUnits, ...pack });
        const less = roundMoney(Math.max(0, own - Number(l.lineDiscount ?? own - l.subtotal)));
        const goods = roundMoney(o.lineItems.reduce((s: number, x: any) => s + +x.subtotal, 0));
        if (goods > Number(o.discountAmount) || !Number(o.discountAmount))
          expect(Number(l.subtotal)).toBe(less);
      }
      return {
        total: Number(i.total),
        invoice: i.items.map(line).sort(),
        order: o.lineItems.map(line).sort(),
        orderTotal: Number(o.total),
        paid: roundMoney(i.payments.reduce((n: number, x: any) => n + Number(x.amount), 0)),
        credit: roundMoney(credits.reduce((n: number, x: any) => n + Number(x.amount), 0)),
      };
    };
    /** "Adjust prices" on the invoice of A at `index`; `bulk` runs it over the customer's invoices. */
    const adjust = async (newUnitPrice: number, { index = 0, bulk = false } = {}) => {
      const all = await p.invoice.findMany({
        where: { tenantId, status: { not: "VOID" } },
        orderBy: { createdAt: "asc" },
        include: { items: true },
      });
      const { id, items } = all[index];
      const row = items.find((r: any) => nameOf(r) === "A");
      const scope = bulk ? "ALL_CUSTOMER_SINCE" : "SINGLE";
      const dto = { scope, items: [{ itemId: row.id, newUnitPrice }] };
      const since = bulk ? { sinceDate: "2020-01-01" } : {};
      return run(() => h.invoicesService.applyPriceAdjustment(id, { ...dto, ...since }));
    };
    const voidAt = async (index: number) => {
      const all = await p.invoice.findMany({
        where: { tenantId, status: { not: "VOID" } },
        orderBy: { createdAt: "asc" },
      });
      return run(() => h.invoicesService.voidInvoice(all[index].id, admin));
    };
    /** Edit payment, as the page sends it. */
    const editPay = async (amount: number, more = {}, index = 0) => {
      const i = await inv();
      const rows = [...i.payments].sort((a: any, b: any) => +a.createdAt - +b.createdAt);
      const dto = { amount, method: "ZELLE", status: rows[index].status, ...more };
      return run(() => h.invoicesService.updatePayment(i.id, rows[index].id, dto, { user: admin }));
    };
    const pay = async (amount: number, status = "PAID", more = {}) => {
      const { id } = await inv();
      const data = { tenantId, invoiceId: id, amount, method: "ZELLE", status, ...more };
      return p.invoicePayment.create({ data });
    };
    const onRun = async () => {
      const own = { tenantId };
      const route = await p.route.create({ data: { ...own, name: slug } });
      const stop = { routeId: route.id, stopNumber: 1, customerId: customer.id };
      const { id: routeStopId } = await p.routeStop.create({ data: { ...own, ...stop } });
      const { id: driverId } = await p.driver.create({
        data: { ...own, userId: users.DRIVER.sub },
      });
      const { id: routeRunId } = await p.routeRun.create({
        data: {
          ...own,
          routeId: route.id,
          scheduledDate: new Date(),
          status: "IN_PROGRESS",
          driverId,
        },
      });
      const { id: routeRunStopId } = await p.routeRunStop.create({
        data: { ...own, routeRunId, routeStopId, stopNumber: 1 },
      });
      const { id } = await order();
      await p.order.update({ where: { id }, data: { routeRunId, routeRunStopId } });
    };

    const amount = (l: Line) => {
      const units = Number(l.line?.boxes ?? l.qty) - Number(l.line?.promoFreeUnits ?? 0);
      return roundMoney(units * l.price - l.less);
    };
    if (state === "SENT") {
      await run(() =>
        h.orders.createSale(
          {
            customerId: customer.id,
            deliveredNow: true,
            items: spec.map((l, i) => ({
              productId: products[i].id,
              qty: l.qty,
              ...(l.line?.boxes ? { boxes: l.line.boxes, pieces: l.line.pieces ?? 0 } : {}),
            })),
            ...(o.off ? { discountAmount: o.off } : {}),
          },
          admin,
        ),
      );
      // the discounts are typed through the real save, on the invoice while it is a draft
      const { id } = await inv();
      await p.invoice.update({ where: { id }, data: { status: "DRAFT" } });
      const typed = Object.fromEntries(spec.map((l, i) => ["ABC"[i], { discount: l.less }]));
      await save(typed, { expectedOrderRevisionNumber: undefined });
      await p.invoice.update({ where: { id }, data: { status: "SENT" } });
    } else {
      const subtotal = roundMoney(spec.reduce((n, l) => n + amount(l), 0));
      const off = o.off ?? 0;
      const tax = roundMoney(((subtotal - off) * Number(o.taxRate ?? 0)) / 100);
      const total = roundMoney(subtotal - off + tax);
      const made = await p.order.create({
        data: {
          tenantId,
          customerId: customer.id,
          status: state === "NO_BILL" ? "CONFIRMED" : "PENDING",
          fulfillPath: "PICKUP",
          subtotal,
          discountAmount: off,
          tax,
          total,
        },
      });
      const rows: any[] = [];
      for (const [position, l] of spec.entries()) {
        const money = { qty: l.qty, unitPrice: l.price, subtotal: amount(l), ...l.line };
        const at = { tenantId, position, productId: products[position].id };
        const { id } = await p.orderItem.create({
          data: {
            ...at,
            orderId: made.id,
            invoicedQty: state === "NO_BILL" ? 0 : l.qty,
            status: "PENDING",
            ...money,
          },
        });
        rows.push({
          ...at,
          orderItemId: id,
          description: products[position].name,
          discount: l.less,
          taxRate: Number(o.taxRate ?? 0) / 100,
          ...money,
        });
      }
      await h.bookSale(
        tenantId,
        made.id,
        spec.map((l, i) => ({ productId: products[i].id, qty: l.qty })),
      );
      if (state !== "NO_BILL")
        await p.invoice.create({
          data: {
            tenantId,
            customerId: customer.id,
            orderId: made.id,
            invoiceNumber: `INV-W3647-${RUN}-${seq}`,
            status: "DRAFT",
            subtotal,
            discount: off,
            taxAmount: tax,
            total,
            items: { create: rows },
          },
        });
    }
    /** What a save leaves on the order: each line's discount. */
    const record = async (orderId: string) => {
      for (const l of await p.orderItem.findMany({ where: { orderId } })) {
        const lineDiscount = roundMoney(Number(l.qty) * Number(l.unitPrice) - Number(l.subtotal));
        await p.orderItem.update({ where: { id: l.id }, data: { lineDiscount } });
      }
    };
    if (state === "NO_BILL" && !o.unrecorded) await record((await order()).id);
    if (o.paid) await pay(...o.paid);
    return {
      p,
      products,
      tenantId,
      customer,
      users,
      inv,
      order,
      save,
      preview,
      edit,
      list,
      show,
      bills,
      part,
      nameOf,
      record,
      pay,
      adjust,
      voidAt,
      editPay,
      onRun,
      run,
      body,
    };
  }
  return { h, world, close };
}
type World = Awaited<ReturnType<Awaited<ReturnType<typeof lineDiscountWorlds>>["world"]>>;

describeDb("W-3647: a line keeps its discount", () => {
  let all: Awaited<ReturnType<typeof lineDiscountWorlds>>;
  const world = (state: State, o?: Opt) => all.world(state, o);
  beforeAll(async () => {
    all = await lineDiscountWorlds();
  }, 120_000);
  afterAll(() => all?.close(), 600_000);

  const price = (unitPrice: number) => ({ A: { unitPrice } });
  /** Three back at the shop needs an answer on a delivered sale. */
  const cameBack = async (w: World, state: State) => {
    if (state !== "SENT") return {};
    const { id } = (await w.order()).lineItems.find((l: any) => l.productId === w.products[0].id);
    return { shippedLines: [{ orderItemId: id, answer: "CAME_BACK" }] };
  };
  const REST = "B 5x10 less 5 = 45";
  const bare = (l: string) => l.replace(/ less [\d.]+/, "");
  const T = 120_000;

  describe.each(["SENT", "UNDELIVERED"] as const)("%s sale, on the invoice page", (state) => {
    it.each([
      ["T1 price 18.00", { unitPrice: 18 }, "A 10x18 less 10 = 170", 215],
      ["T3 9 of 10", { qty: 9 }, "A 9x20 less 10 = 170", 215],
      ["T4 a note only", { notes: "hello" }, "A 10x20 less 10 = 190", 235],
      ["T6 price 0.50", { unitPrice: 0.5 }, "A 10x0.5 less 5 = 0", 45],
    ])(
      "%s",
      async (_name, change: any, line, total) => {
        const w = await world(state);
        const header = change.qty ? await cameBack(w, state) : {};
        expect(await w.preview({ A: change }, header)).toMatchObject({
          after: total,
          refuse: null,
        });
        await w.save({ A: change }, header);
        expect(await w.show()).toMatchObject({
          total,
          invoice: [line, REST],
          order: [bare(line), bare(REST)],
          orderTotal: total,
        });
      },
      T,
    );

    /** Prices of A one after the other: the total after each. */
    it.each([
      ["T2 18.00 and back", {}, [18, 20], [215, 235]],
      ["0.50 and back", ONE, [0.5, 20], [0, 190]],
      // one line alone at 0.00 is refused on a sent invoice, on master too (ZERO_TOTAL)
      ["0.00 and back", {}, [0, 20], [45, 235]],
      ["0.50, 0.40 and back", ONE, [0.5, 0.4, 20], [0, 0, 190]],
      ["A15 1.50 beside 8.00 off the order, and back", { ...ONE, off: 8 }, [1.5, 20], [0, 182]],
    ])(
      "%s",
      async (_name, o: Opt, prices: number[], totals: number[]) => {
        const w = await world(state, o);
        const seen: number[] = [];
        for (const [i, to] of prices.entries()) {
          expect(await w.preview(price(to))).toMatchObject({ after: totals[i], refuse: null });
          await w.save(price(to));
          const now = await w.show();
          expect(now.orderTotal).toBe(now.total);
          seen.push(now.total);
        }
        expect(seen).toEqual(totals);
        expect((await w.show()).invoice[0]).toBe("A 10x20 less 10 = 190");
      },
      T,
    );

    it(
      "A15 the lines give way to the order's discount, and the other line edited keeps both right",
      async () => {
        const w = await world(state, {
          lines: [
            { qty: 10, price: 1, less: 5 },
            { qty: 5, price: 10, less: 5 },
          ],
          off: 8,
        });
        await w.save({ B: { unitPrice: 1.2 } }); // goods 5.00 + 1.00, 8.00 off
        expect(await w.show()).toMatchObject({ total: 0, orderTotal: 0 });
        await w.save({ B: { unitPrice: 10 } });
        expect(await w.show()).toMatchObject({
          total: 42,
          invoice: ["A 10x1 less 5 = 5", REST],
        });
      },
      T,
    );

    it(
      "an order note between, and the same save twice",
      async () => {
        const w = await world(state, ONE);
        await w.save(price(0.5));
        await w.save(price(0.5));
        await w.run(async () =>
          all.h.orders.updateOrderItems(
            (await w.order()).id,
            { items: [], orderNotes: "call first" },
            w.users.TENANT_ADMIN,
          ),
        );
        await w.save(price(20));
        expect(await w.show()).toMatchObject({ total: 190, orderTotal: 190 });
      },
      T,
    );

    // the page of a sale leaves the discount out; one open since before this change sends the recorded 0
    it.each([undefined, 0])(
      "T5 no record of a discount, the page sends %s: the line is billed as on master",
      async (discount) => {
        const w = await world(state);
        await w.p.invoiceItem.updateMany({
          where: { tenantId: w.tenantId },
          data: { discount: 0 },
        });
        await w.p.orderItem.updateMany({
          where: { tenantId: w.tenantId },
          data: { lineDiscount: null },
        });
        await w.save({ A: { unitPrice: 18, discount } });
        expect(await w.show()).toMatchObject({
          total: 225,
          invoice: ["A 10x18 less 0 = 180", "B 5x10 less 0 = 45"],
        });
      },
      T,
    );
  });
});

describeDb("W-3647: a line keeps its discount at every door", () => {
  let all: Awaited<ReturnType<typeof lineDiscountWorlds>>;
  const world = (state: State, o?: Opt) => all.world(state, o);
  beforeAll(async () => {
    all = await lineDiscountWorlds();
  }, 120_000);
  afterAll(() => all?.close(), 600_000);
  const T = 120_000;
  const REST = "B 5x10 less 5 = 45";

  it.each(["SENT", "UNDELIVERED"] as const)(
    "T11 %s: price 18.00 on the order page",
    async (state) => {
      const w = await world(state);
      await w.edit({ A: { unitPrice: 18 } });
      expect(await w.show()).toMatchObject({
        total: 215,
        invoice: ["A 10x18 less 10 = 170", REST],
        order: ["A 10x18 = 170", "B 5x10 = 45"],
        orderTotal: 215,
      });
    },
    T,
  );

  it.each([
    ["SENT", {}],
    ["SENT", { unitPrice: 20 }],
    ["UNDELIVERED", {}],
    ["UNDELIVERED", { unitPrice: 20 }],
  ] as Array<[State, object]>)(
    "%s: a note alone on the order page, sent with %j",
    async (state, same) => {
      const w = await world(state);
      await w.edit({ A: { notes: "ring twice", ...same } });
      expect(await w.show()).toMatchObject({
        total: 235,
        invoice: ["A 10x20 less 10 = 190", REST],
        order: ["A 10x20 = 190", "B 5x10 = 45"],
        orderTotal: 235,
      });
    },
    T,
  );

  // an order without an invoice: a full list over a hand-made draft is refused with or without a discount
  it.each([
    ["staff", "TENANT_ADMIN"],
    ["customer", "CUSTOMER"],
  ] as const)(
    "T15 a full list by %s: A as it is, B 4",
    async (_n, who) => {
      const w = await world("NO_BILL");
      await w.list({ B: 4 }, who);
      const o = await w.order();
      expect(o.lineItems.map((l: any) => Number(l.subtotal)).sort()).toEqual([190, 35]);
      expect(Number(o.total)).toBe(225);
    },
    T,
  );

  it.each([
    ["10, 1, 10 at 5.00 less 10.00", 5, [10, 1, 10], [40, 0, 40]],
    ["9 at 20.00 less 10.00", 20, [9], [170]],
  ])(
    "a customer's list, quantity %s",
    async (_n, price, qtys, totals) => {
      const w = await world("NO_BILL", { lines: [{ ...A, price }] });
      const seen: number[] = [];
      for (const qty of qtys) {
        await w.list({ A: qty }, "CUSTOMER");
        seen.push(Number((await w.order()).total));
      }
      expect(seen).toEqual(totals);
    },
    T,
  );

  it(
    "quantity 9 by a driver",
    async () => {
      const w = await world("UNDELIVERED", ONE);
      await w.onRun();
      await w.edit({ A: { qty: 9 } }, "DRIVER");
      expect(await w.show()).toMatchObject({ total: 170, orderTotal: 170 });
    },
    T,
  );

  it.each([
    ["10 to 12", (_id: string) => ({ type: "CHANGE_QTY", payload: { newQty: 12 } })],
    ["2 more", (id: string) => ({ type: "ADD_ITEM", payload: { productId: id, qty: 2 } })],
  ])(
    "T16 a change approved at the stop, %s",
    async (_n, ask) => {
      const w = await world("UNDELIVERED", ONE);
      await w.onRun();
      const o = await w.order();
      const cr = await w.p.changeRequest.create({
        data: {
          tenantId: w.tenantId,
          orderId: o.id,
          orderItemId: o.lineItems[0].id,
          ...ask(w.products[0].id),
        },
      });
      await w.run(() => all.h.orders.approveChangeRequestAtStop(cr.id, w.users.DRIVER));
      expect(await w.show()).toMatchObject({ orderTotal: 230, total: 230 });
    },
    T,
  );

  it(
    "the product swapped after the discount gave way has none",
    async () => {
      const w = await world("UNDELIVERED", ONE);
      await w.save({ A: { unitPrice: 0.5 } });
      const data = { name: "New", unit: "ea", pricePerUnit: 7, currentStock: 9 };
      const made = await w.p.product.create({ data: { ...data, tenantId: w.tenantId } });
      await w.save({
        A: { id: undefined, productId: made.id, description: "New", unitPrice: 7, discount: 0 },
      });
      expect(await w.show()).toMatchObject({ total: 70, orderTotal: 70 });
    },
    T,
  );

  describe("part bills", () => {
    it.each([
      ["T12 price 18.00", { unitPrice: 18 }, "A 6x18 less 6 = 102", 170],
      ["T22 raised to 12", { qty: 12 }, "A 6x20 less 5 = 115", 230],
    ])(
      "%s: a draft of 6 of 10",
      async (_n, change, bill, orderTotal) => {
        const w = await world("NO_BILL", ONE);
        await w.part(6);
        expect(await w.bills()).toEqual(["A 6x20 less 6 = 114"]);
        await w.edit({ A: change });
        expect(await w.bills()).toEqual([bill]);
        expect(Number((await w.order()).total)).toBe(orderTotal);
      },
      T,
    );

    it(
      "T13 three bills of 3, 3 and 4 give 190.00 and 10.00 in all",
      async () => {
        const w = await world("NO_BILL", ONE);
        for (const n of [3, 3, 4]) await w.part(n);
        const items = await w.p.invoiceItem.findMany({ where: { tenantId: w.tenantId } });
        const sum = (k: string) => items.reduce((n: number, r: any) => n + Number(r[k]), 0);
        expect([sum("subtotal"), sum("discount")].map((n) => n.toFixed(2))).toEqual([
          "190.00",
          "10.00",
        ]);
      },
      T,
    );

    it(
      "T13 10 billed and sent, raised to 12: the last 2 are 40.00",
      async () => {
        const w = await world("NO_BILL", ONE);
        await w.part(10);
        await w.p.invoice.updateMany({
          where: { tenantId: w.tenantId },
          data: { status: "SENT" },
        });
        // raised by a road that leaves the sent bill alone
        const raised = { qty: 12, subtotal: 230 };
        await w.p.orderItem.updateMany({ where: { tenantId: w.tenantId }, data: raised });
        await w.p.order.updateMany({
          where: { tenantId: w.tenantId },
          data: { subtotal: 230, total: 230 },
        });
        await w.part(2);
        expect(await w.bills()).toEqual(["A 10x20 less 10 = 190", "A 2x20 less 0 = 40"]);
        expect(Number((await w.order()).total)).toBe(230);
      },
      T,
    );

    it.each(["SENT", "VOID"])(
      "T17 guard: 3 x 20.00 and 2 x 25.00 on two %s invoices, order price 24.00",
      async (status) => {
        const w = await world("NO_BILL", {
          lines: [{ qty: 5, price: 25, less: 15 }],
          unrecorded: true,
        });
        const o = await w.order();
        for (const [qty, unitPrice] of [
          [3, 20],
          [2, 25],
        ])
          await w.p.invoice.create({
            data: {
              tenantId: w.tenantId,
              customerId: w.customer.id,
              orderId: o.id,
              invoiceNumber: `INV-W3647-T17-${o.id.slice(0, 8)}-${qty}`,
              status,
              subtotal: qty * unitPrice,
              total: qty * unitPrice,
              items: {
                create: [
                  {
                    tenantId: w.tenantId,
                    orderItemId: o.lineItems[0].id,
                    productId: w.products[0].id,
                    description: "A",
                    qty,
                    unitPrice,
                    subtotal: qty * unitPrice,
                  },
                ],
              },
            },
          });
        all.h.switchOn.delete(w.tenantId);
        await w.edit({ A: { unitPrice: 24 } });
        expect(Number((await w.order()).total)).toBe(120);
      },
      T,
    );
  });

  describe("a line nobody discounted, after bills at two prices", () => {
    const plain = (qty: number, price: number) => ({
      lines: [{ qty, price, less: 0 }],
      unrecorded: true,
    });
    /** 10 x 20.00 billed 5 and 5, one bill adjusted to 25.00 and voided: the order line reads 10 x 25.00 = 225.00. */
    const oneVoided = async () => {
      const w = await world("NO_BILL", plain(10, 20));
      await w.part(5);
      await w.part(5);
      await w.adjust(25, { index: 1 });
      await w.voidAt(1);
      expect((await w.order()).lineItems.map((l: any) => Number(l.subtotal))).toEqual([225]);
      return w;
    };
    it(
      "one of two bills voided, billed again: 112.50, as on master",
      async () => {
        const w = await oneVoided();
        await w.part(5);
        // which bill's unit price the line shows is not fixed: the sync reads the bills unsorted
        const amounts = (await w.bills()).map((l: string) => l.replace(/x\d+/, ""));
        expect(amounts).toEqual(["A 5 less 0 = 100", "A 5 less 0 = 112.5"]);
      },
      T,
    );
    it(
      "one of two bills voided, order price 26.00: 260.00",
      async () => {
        const w = await oneVoided();
        await w.edit({ A: { unitPrice: 26 } });
        expect(Number((await w.order()).total)).toBe(260);
      },
      T,
    );
    it(
      "3 x 20.00 and 2 x 25.00 both voided and billed again as one: price 24.00 is 120.00",
      async () => {
        const w = await world("NO_BILL", plain(5, 20));
        await w.part(3);
        await w.part(2);
        await w.adjust(25, { index: 1 });
        await w.voidAt(1);
        await w.voidAt(0);
        await w.part(5);
        // the price shown is that of whichever bill master's sync read last
        expect(await w.bills()).toEqual([expect.stringMatching(/^A 5x2[05] less 0 = 110$/)]);
        await w.edit({ A: { unitPrice: 24 } });
        expect(Number((await w.order()).total)).toBe(120);
      },
      T,
    );
  });

  describe("other line shapes", () => {
    const boxes = (n: number, more = {}) => ({
      line: { boxes: n, pieces: 0, unitsPerBox: 12, ...more },
      product: { unitsPerBox: 12 },
    });
    const twoBoxes: Line = { qty: 24, price: 60, less: 10, ...boxes(2) };
    const free: Line = { qty: 144, price: 35, less: 10, ...boxes(12, { promoFreeUnits: 2 }) };
    it(
      "T7 2 boxes at 60.00 less 10.00, price 55.00",
      async () => {
        const w = await world("UNDELIVERED", { lines: [twoBoxes] });
        await w.save({ A: { unitPrice: 55 } });
        expect(await w.show()).toMatchObject({
          total: 100,
          invoice: ["A 24x55 less 10 = 100"],
          orderTotal: 100,
        });
      },
      T,
    );
    it(
      "T7 a Case line, price 55.00, then 20 pieces of the same product",
      async () => {
        const w = await world("UNDELIVERED", {
          lines: [{ ...twoBoxes, ...boxes(2, { unitLabel: "Case" }) }],
        });
        await w.p.productUnit.create({
          data: {
            tenantId: w.tenantId,
            productId: w.products[0].id,
            label: "Case",
            factorToBase: 12,
            price: "60.00",
          },
        });
        const each = { label: "Piece", factorToBase: 1, price: "5.00" };
        const productId = w.products[0].id;
        await w.p.productUnit.create({ data: { tenantId: w.tenantId, productId, ...each } });
        await w.save({ A: { unitPrice: 55 } });
        expect(await w.show()).toMatchObject({ total: 100, orderTotal: 100 });
        await w.edit({ A: { productId, unitLabel: "Piece", qty: 20, unitPrice: 5 } });
        expect(await w.show()).toMatchObject({ total: 90, orderTotal: 90 });
      },
      T,
    );
    it(
      "T8 12 boxes, 2 free, 35.00 less 10.00, a note",
      async () => {
        const w = await world("UNDELIVERED", { lines: [free] });
        await w.save({ A: { notes: "hello" } });
        expect(await w.show()).toMatchObject({ total: 340, orderTotal: 340 });
        expect((await w.show()).invoice[0]).toContain("less 10");
      },
      T,
    );
    it(
      "T9 a category tax of 10 percent, price 18.00: 17.00",
      async () => {
        const w = await world("UNDELIVERED", ONE);
        const category = await w.p.trackedCategory.create({
          data: { tenantId: w.tenantId, name: `c-${w.tenantId}` },
        });
        const trackedCategoryId = category.id;
        const own = { where: { tenantId: w.tenantId } };
        await w.p.product.updateMany({ ...own, data: { trackedCategoryId } });
        await w.p.orderItem.updateMany({
          ...own,
          data: {
            trackedCategoryId,
            categoryTaxType: "PERCENT_OF_SALE",
            categoryTaxRate: 0.1,
            categoryTaxAmount: 19,
            categoryPriceIncludesTax: false,
          },
        });
        await w.p.order.updateMany({ ...own, data: { hasRegulated: true, total: 209 } });
        await w.edit({ A: { unitPrice: 18 } });
        const o = await w.order();
        expect(
          [o.lineItems[0].subtotal, o.lineItems[0].categoryTaxAmount, o.total].map(Number),
        ).toEqual([170, 17, 187]);
      },
      T,
    );
  });

  it(
    "correction 1: a discount typed smaller on the invoice's own page stays smaller",
    async () => {
      const w = await world("SENT", ONE);
      await w.save({ A: { unitPrice: 0.5 } }); // 10.00 gave way
      const where = { where: { tenantId: w.tenantId } };
      await w.p.invoice.updateMany({ ...where, data: { status: "DRAFT" } });
      all.h.switchOn.delete(w.tenantId); // the invoice's own save, with its back-sync
      await w.save(
        { A: { unitPrice: 0.4, discount: 4 } },
        { expectedOrderRevisionNumber: undefined },
      );
      all.h.switchOn.add(w.tenantId);
      await w.p.invoice.updateMany({ ...where, data: { status: "SENT" } });
      await w.save({ A: { unitPrice: 20 } });
      expect(await w.show()).toMatchObject({ total: 196, orderTotal: 196 });
    },
    T,
  );

  /** The invoice's own page, on a draft: its box shows the discount and a person can type another. */
  describe("the draft's own page", () => {
    const page = async (o?: Opt) => {
      const w = await world("SENT", { ...ONE, ...o });
      await w.p.invoice.updateMany({ where: { tenantId: w.tenantId }, data: { status: "DRAFT" } });
      all.h.switchOn.delete(w.tenantId);
      const save = async (change: object) => {
        await w.save({ A: change }, { expectedOrderRevisionNumber: undefined });
        const now = await w.show();
        expect(now.orderTotal).toBe(now.total);
        return [now.total, Number((await w.order()).lineItems[0].lineDiscount)];
      };
      return { w, save };
    };
    it.each([
      [
        "0.00 and back, the box left alone",
        [{ unitPrice: 0 }, { unitPrice: 20 }],
        [
          [0, 10],
          [190, 10],
        ],
      ],
      [
        "0.50 and back, the box left alone",
        [{ unitPrice: 0.5 }, { unitPrice: 20 }],
        [
          [0, 10],
          [190, 10],
        ],
      ],
      [
        "typed as 0, then 19.50: it stays gone",
        [{ discount: 0 }, { unitPrice: 19.5 }],
        [
          [200, 0],
          [195, 0],
        ],
      ],
      [
        "typed as 4 while it had given way",
        [{ unitPrice: 0.5 }, { discount: 4 }, { unitPrice: 20 }],
        [
          [0, 10],
          [1, 4],
          [196, 4],
        ],
      ],
    ])(
      "%s",
      async (_n, changes: object[], want) => {
        const { save } = await page();
        const seen: number[][] = [];
        for (const c of changes) seen.push(await save(c));
        expect(seen).toEqual(want);
      },
      T,
    );
    it(
      "an old line, its order line empty: 0.50 fills it, and back",
      async () => {
        const { w, save } = await page();
        await w.p.orderItem.updateMany({
          where: { tenantId: w.tenantId },
          data: { lineDiscount: null },
        });
        expect(await save({ unitPrice: 0.5 })).toEqual([0, 10]);
        expect(await save({ unitPrice: 20 })).toEqual([190, 10]);
      },
      T,
    );
  });

  it(
    "voided and billed again while the price was 0.00, then 20.00: 190.00",
    async () => {
      const w = await world("NO_BILL", ONE);
      await w.edit({ A: { unitPrice: 0 } });
      await w.part(10);
      await w.voidAt(0);
      await w.part(10);
      expect(await w.bills()).toEqual(["A 10x0 less 0 = 0"]);
      await w.edit({ A: { unitPrice: 20 } });
      expect(await w.bills()).toEqual(["A 10x20 less 10 = 190"]);
      expect(Number((await w.order()).total)).toBe(190);
    },
    T,
  );

  it(
    "two part bills, one cut to 0.50 by Adjust prices and back",
    async () => {
      const w = await world("NO_BILL", ONE);
      await w.part(6);
      await w.part(4);
      await w.adjust(0.5, { index: 0 });
      expect(await w.bills()).toEqual(["A 6x0.5 less 3 = 0", "A 4x20 less 4 = 76"]);
      await w.adjust(20, { index: 0 });
      expect(await w.bills()).toEqual(["A 6x20 less 6 = 114", "A 4x20 less 4 = 76"]);
      const o = await w.order();
      expect([o.total, o.lineItems[0].lineDiscount].map(Number)).toEqual([190, 10]);
    },
    T,
  );

  it(
    "an edit answers with the figure as a number, for the page that opens again before it reads",
    async () => {
      const w = await world("NO_BILL", ONE);
      const r: any = await w.edit({ A: { unitPrice: 18 } });
      expect(r.lineItems.map((l: any) => l.lineDiscount)).toEqual([10]);
    },
    T,
  );

  it(
    "a discount typed on the invoice, then ANOTHER line's price on the order page: the row still shows it",
    async () => {
      const w = await world("SENT");
      await w.edit({ B: { unitPrice: 9 } });
      expect(await w.show()).toMatchObject({
        total: 230,
        invoice: ["A 10x20 less 10 = 190", "B 5x9 less 5 = 40"],
        orderTotal: 230,
      });
    },
    T,
  );

  it.each([
    [20, 390 - 10, [0.5]],
    [20, 380, []],
  ])(
    "correction 3: two orders merged, then price %s: %s",
    async (to, total, first: number[]) => {
      const w = await world("NO_BILL", ONE);
      for (const unitPrice of first) await w.edit({ A: { unitPrice } });
      const { lineItems, id: _id, ...one } = await w.order();
      const { id: _l, orderId: _o, components: _c, ...li } = lineItems[0];
      const { orderNumber: _n, ...rest } = one;
      const two = await w.p.order.create({ data: { ...rest, status: "PENDING" } });
      const base = { ...li, orderId: two.id, unitPrice: 20, subtotal: 190, originalPrice: null };
      await w.p.orderItem.create({ data: base });
      await w.record(two.id);
      if (first.length)
        await w.run(async () =>
          all.h.orders.updateOrderItems(
            two.id,
            {
              items: [
                {
                  id: (await w.p.orderItem.findFirst({ where: { orderId: two.id } })).id,
                  qty: 10,
                  unitPrice: first[0],
                },
              ],
            },
            w.users.TENANT_ADMIN,
          ),
        );
      await w.p.order.updateMany({
        where: { tenantId: w.tenantId },
        data: { status: "PENDING", updatedAt: new Date(Date.now() - 60_000) },
      });
      await w.run(() => all.h.orders.forceConsolidateCustomer(w.customer.id));
      const merged = await w.order();
      expect(merged.lineItems.map((l: any) => Number(l.qty))).toEqual([20]);
      expect(Number(merged.total)).toBe(first.length ? 0 : 380);
      await w.edit({ A: { unitPrice: to } });
      expect(Number((await w.order()).total)).toBe(total);
    },
    T,
  );

  it(
    "a merge moves a line without a product at its stored amount, 2 x 10.00 = 15.00",
    async () => {
      const w = await world("NO_BILL", ONE);
      const { lineItems: _l, id: _id, orderNumber: _n, ...one } = await w.order();
      const two = await w.p.order.create({ data: { ...one, status: "PENDING", total: 15 } });
      const fee = {
        name: "Fee",
        qty: 2,
        unitPrice: 10,
        subtotal: 15,
        priceType: "MANUAL" as const,
      };
      await w.p.orderItem.create({ data: { ...fee, tenantId: w.tenantId, orderId: two.id } });
      await w.p.order.updateMany({
        where: { tenantId: w.tenantId },
        data: { status: "PENDING", updatedAt: new Date(Date.now() - 60_000) },
      });
      await w.run(() => all.h.orders.forceConsolidateCustomer(w.customer.id));
      const rows = await w.p.orderItem.findMany({
        where: { tenantId: w.tenantId, name: "Fee", status: { not: "CANCELLED" } },
        orderBy: { createdAt: "desc" },
      });
      expect(rows.map((r: any) => Number(r.subtotal))[0]).toBe(15);
      const live = await w.p.order.findMany({
        where: { tenantId: w.tenantId, status: { not: "CANCELLED" } },
      });
      expect(live.map((o: any) => Number(o.total))).toEqual([205]);
    },
    T,
  );
});

describeDb("W-3647: a line keeps its discount, with money on the invoice", () => {
  let all: Awaited<ReturnType<typeof lineDiscountWorlds>>;
  const sent = (o?: Opt) => all.world("SENT", { ...ONE, paid: [190], ...o });
  beforeAll(async () => {
    all = await lineDiscountWorlds();
  }, 120_000);
  afterAll(() => all?.close(), 600_000);
  const T = 120_000;
  const to = (unitPrice: number) => ({ A: { unitPrice } });
  /** A driver's cash on a run: the run counts it, so what stands above the total waits on the invoice. */
  const onRun = async (o?: Opt, amount = 190) => {
    const w = await all.world("SENT", { ...ONE, ...o });
    await w.onRun();
    await w.pay(amount, "PAID", { method: "CASH" });
    return w;
  };
  const HELD = { response: { heldBy: "PAYMENT_ON_RUN_OR_TILL" } };
  /** Money that waits on the invoice is `paid` above `total`; money moved is `credit`. */
  const saved = async (w: World, unitPrice: number, want: object) => {
    const { total } = want as { total: number };
    expect(await w.preview(to(unitPrice))).toMatchObject({ after: total, refuse: null });
    await w.save(to(unitPrice));
    expect(await w.show()).toMatchObject({ orderTotal: total, ...want });
  };
  /** 175.00 of credit: `line` ties it to A, `order` puts it on the order, `used` applies it to the invoice. */
  const memo = async (w: World, how: { line?: boolean; order?: boolean; amount?: number } = {}) => {
    const [i, o, amount] = [await w.inv(), await w.order(), how.amount ?? 175];
    const own = { tenantId: w.tenantId };
    const made = await w.p.creditNote.create({
      data: {
        ...own,
        customerId: w.customer.id,
        ...(how.order ? {} : { invoiceId: i.id }),
        creditNoteNumber: `CN-${w.tenantId.slice(0, 8)}`,
        amount,
        status: "ISSUED",
        ...(how.line
          ? { items: { create: [{ ...own, invoiceItemId: i.items[0].id, amount, qty: 1 }] } }
          : {}),
      },
    });
    if (how.order)
      await w.p.orderCreditNote.create({
        data: { ...own, orderId: o.id, creditNoteId: made.id },
      });
    return () => w.p.creditNote.findUnique({ where: { id: made.id } });
  };

  it.each([
    ["T14 price 18.00", {}, 18, { total: 170, paid: 170, credit: 20 }],
    ["A1 office, 19.50", {}, 19.5, { total: 185, paid: 185, credit: 5 }],
    [
      "A9 10 percent tax",
      { taxRate: "10", paid: [209] },
      19.5,
      { total: 203.5, paid: 203.5, credit: 5.5 },
    ],
  ] as Array<[string, Opt, number, object]>)(
    "%s",
    async (_n, o, price, want) => saved(await sent(o), price, want),
    T,
  );

  it(
    "A2 a paid walk-in sale is refused at its own door, as on master",
    async () => {
      const w = await sent({ walkIn: true });
      const paid = { response: { code: "WALK_IN_SALE_PAID" } };
      await expect(w.save(to(19.5))).rejects.toMatchObject(paid);
    },
    T,
  );

  it.each([
    ["A3 19.50", {}, 190, { total: 185, paid: 190, credit: 0 }],
    ["A9 10 percent tax, 19.50", { taxRate: "10" }, 209, { total: 203.5, paid: 209, credit: 0 }],
  ] as Array<[string, Opt, number, object]>)(
    "a driver's cash on a run stays as it is: %s",
    async (_n, o, amount, want) => saved(await onRun(o, amount), 19.5, want),
    T,
  );

  it(
    "A4 a credit memo on the invoice, 19.50: the money waits and the memo is unchanged",
    async () => {
      const w = await sent();
      const now = await memo(w, { amount: 5 });
      const before = await now();
      await saved(w, 19.5, { total: 185, paid: 190, credit: 0 });
      expect(Number((await now()).amount)).toBe(Number(before.amount));
    },
    T,
  );

  it(
    "A5 a payment not confirmed, 19.50; confirmed as it stands; then a note settles it",
    async () => {
      const w = await sent({ paid: [190, "DRAFT"] });
      await saved(w, 19.5, { total: 185, paid: 190, credit: 0 });
      const i = await w.inv();
      const confirm = (amount: number) =>
        w.run(() =>
          all.h.invoicesService.updatePayment(
            i.id,
            i.payments[0].id,
            { amount, method: "ZELLE", status: "PAID" },
            { user: w.users.TENANT_ADMIN },
          ),
        );
      await expect(confirm(191)).rejects.toThrow(); // more than is stored: judged as before
      await confirm(190);
      expect(await w.show()).toMatchObject({ total: 185, paid: 190 });
      await w.save({ A: { notes: "hello" } });
      expect(await w.show()).toMatchObject({ total: 185, paid: 185, credit: 5 });
    },
    T,
  );

  it.each([
    ["10.00 off its line", ONE],
    ["no discount", { lines: [{ qty: 10, price: 19, less: 0 }] }],
  ] as Array<[string, Opt]>)(
    "a second waiting 190.00 on a 190.00 sale with %s can't be confirmed: 409",
    async (_n, o) => {
      const w = await all.world("SENT", o);
      await w.pay(190, "PAID");
      await w.pay(190, "DRAFT");
      await expect(w.editPay(190, { status: "PAID", method: "CASH" }, 1)).rejects.toMatchObject({
        response: { code: "UNCONFIRMED_PAYMENT_SUPERSEDED" },
      });
      expect((await w.inv()).payments.map((x: any) => x.status).sort()).toEqual(["DRAFT", "PAID"]);
    },
    T,
  );

  describe("a payment after 19.50 left 185.00: whatever is stored can be saved again", () => {
    const after = async (...paid: Array<[number, string]>) => {
      const w = await all.world("SENT", ONE);
      for (const [amount, status] of paid) await w.pay(amount, status);
      if (paid[0][1] === "PAID") {
        // money taken on a run stays on the invoice
        await w.onRun();
        await w.p.invoicePayment.updateMany({
          where: { tenantId: w.tenantId },
          data: { method: "CASH" },
        });
      }
      await w.save(to(19.5));
      expect(await w.show()).toMatchObject({ total: 185, paid: 190 });
      return w;
    };
    it.each([
      ["190.00 confirmed, a note", [[190, "PAID"]], 0, { notes: "x", method: "CASH" }],
      ["190.00 confirmed, confirmed again", [[190, "PAID"]], 0, { status: "PAID", method: "CASH" }],
      ["190.00 waiting, a note", [[190, "DRAFT"]], 0, { notes: "x" }],
      [
        "185.00 confirmed and 5.00 waiting, the 5.00 confirmed",
        [
          [185, "PAID"],
          [5, "DRAFT"],
        ],
        1,
        { status: "PAID", method: "CASH" },
      ],
    ] as Array<[string, Array<[number, string]>, number, object]>)(
      "%s",
      async (_n, paid, index, change) => {
        const w = await after(...paid);
        await w.editPay(paid[index][0], change, index);
        expect(await w.show()).toMatchObject({ total: 185, paid: 190 });
        await expect(w.editPay(paid[index][0] + 1, change, index)).rejects.toThrow();
      },
      T,
    );
  });

  describe("a payment on a sale that 19.50 left at 185.00", () => {
    /** The payment rows, oldest first: amount and status. */
    const rows = async (w: World) =>
      [...(await w.inv()).payments]
        .sort((a: any, b: any) => +a.createdAt - +b.createdAt)
        .map((x: any) => `${Number(x.amount)} ${x.status}`);
    const waiting = (status: string) => async () => {
      const w = await sent({ paid: [190, status] });
      await w.save(to(19.5));
      return w;
    };
    const draft = async () => {
      const w = await all.world("UNDELIVERED", { ...ONE, paid: [190] });
      await w.save(to(19.5));
      return w;
    };
    const run = async () => {
      const w = await onRun();
      await w.save(to(19.5));
      return w;
    };
    const adjusted = async () => {
      const w = await sent({ paid: [188] });
      await w.adjust(19.5);
      return w;
    };
    it.each([
      ["on an undelivered draft", draft, 190, "PAID"],
      ["cash from a run", run, 190, "PAID"],
      ["after Adjust prices", adjusted, 188, "PAID"],
      ["waiting, put back as waiting", waiting("DRAFT"), 190, "DRAFT"],
      ["waiting, put back as paid", waiting("DRAFT"), 190, "PAID"],
    ] as Array<[string, () => Promise<World>, number, string]>)(
      "voided by mistake, it goes back at its amount: %s",
      async (_n, make, amount, status) => {
        const w = await make();
        const method = (await w.inv()).payments[0].method;
        await w.editPay(amount, { status: "VOID", method });
        expect(await rows(w)).toEqual([`${amount} VOID`]);
        await w.editPay(amount, { status, method });
        expect(await rows(w)).toEqual([`${amount} ${status}`]);
        expect((await w.show()).total).toBe(185);
      },
      T,
    );
    it(
      "guard: a second 190.00 is still refused",
      async () => {
        const w = await draft();
        await w.pay(190, "VOID");
        await expect(w.editPay(190, { status: "PAID" }, 1)).rejects.toThrow(/already covers/);
        expect(await rows(w)).toEqual(["190 PAID", "190 VOID"]);
      },
      T,
    );
    it(
      "guard: a payment that gave 5.00 to credit goes back at 185.00, not at 190.00",
      async () => {
        const w = await sent({ paid: [190] });
        await w.save(to(19.5));
        expect(await rows(w)).toEqual(["185 PAID"]);
        await w.p.invoicePayment.updateMany({
          where: { tenantId: w.tenantId },
          data: { status: "VOID" },
        });
        await expect(w.editPay(190, { status: "PAID" })).rejects.toThrow();
        await w.editPay(185, { status: "PAID" });
        expect(await rows(w)).toEqual(["185 PAID"]);
      },
      T,
    );
    it.each([
      ["paid, on an undelivered draft", draft, "PAID"],
      ["waiting", waiting("DRAFT"), "DRAFT"],
    ] as Array<[string, () => Promise<World>, string]>)(
      "190.00 lowered to 189.00 saves: %s",
      async (_n, make, status) => {
        const w = await make();
        await w.editPay(189);
        expect(await rows(w)).toEqual([`189 ${status}`]);
      },
      T,
    );
  });

  describe("Adjust prices over a customer's two sales, 190.00 and 77.00", () => {
    const two = async () => {
      const w = await all.world("SENT", ONE);
      const items = [{ productId: w.products[0].id, qty: 4 }];
      const sale = { customerId: w.customer.id, deliveredNow: true, items };
      await w.run(() => all.h.orders.createSale(sale, w.users.TENANT_ADMIN));
      const invoice = await w.p.invoice.findFirstOrThrow({
        where: { tenantId: w.tenantId },
        orderBy: { createdAt: "desc" },
        include: { items: true },
      });
      const [i, { id: line, orderItemId }] = [{ where: { id: invoice.id } }, invoice.items[0]];
      const money = { discount: 3, subtotal: 77 };
      await w.p.invoiceItem.update({ where: { id: line }, data: money });
      await w.p.invoice.update({ ...i, data: { subtotal: 77, total: 77 } });
      await w.p.orderItem.update({ where: { id: orderItemId }, data: { subtotal: 77 } });
      const totals = { subtotal: 77, total: 77 };
      await w.p.order.update({ where: { id: invoice.orderId }, data: totals });
      const pay = (amount: number) =>
        w.p.invoicePayment.create({
          data: {
            tenantId: w.tenantId,
            invoiceId: i.where.id,
            amount,
            method: "ZELLE",
            status: "PAID",
          },
        });
      const second = async () => {
        const { total, status } = await w.p.invoice.findUniqueOrThrow(i);
        return `${Number(total)} ${status}`;
      };
      return { w, pay, second, number: invoice.invoiceNumber };
    };
    const left = (number: string) =>
      `${number} is paid, so its price stayed the same. Open it to change it.`;
    it(
      "the second sale comes back too: 0.50 and back",
      async () => {
        const { w, second } = await two();
        expect(await second()).toBe("77 SENT");
        await w.adjust(0.5, { bulk: true });
        expect(await second()).toBe("0 PAID");
        const back = await w.adjust(20, { bulk: true });
        expect(Number((await w.inv()).total)).toBe(190);
        expect(await second()).toBe("77 SENT");
        expect(back.notice).toBeUndefined();
      },
      T,
    );
    it(
      "75.00 paid, 19.50 and back: it stays paid and is named, and its own page changes it",
      async () => {
        const { w, pay, second, number } = await two();
        await pay(75);
        await w.adjust(19.5, { bulk: true });
        expect(await second()).toBe("75 PAID");
        expect((await w.adjust(20, { bulk: true })).notice).toBe(left(number));
        expect(await second()).toBe("75 PAID");
        await w.adjust(20, { index: 1 });
        expect(await second()).toBe("77 PARTIAL");
      },
      T,
    );
    it(
      "guard: a sale paid in full at 77.00 is not touched by bulk",
      async () => {
        const { w, pay, second, number } = await two();
        await pay(77);
        await w.p.invoice.updateMany({
          where: { tenantId: w.tenantId, invoiceNumber: number },
          data: { status: "PAID" },
        });
        expect((await w.adjust(21, { bulk: true })).notice).toBe(left(number));
        expect(await second()).toBe("77 PAID");
      },
      T,
    );
  });

  it(
    "a paid draft of an undelivered order, 19.50: 5.00 waits, and a note saves",
    async () => {
      const w = await all.world("UNDELIVERED", { ...ONE, paid: [190] });
      await saved(w, 19.5, { total: 185, paid: 190, credit: 0 });
      await w.save({ A: { notes: "hello" } });
      expect(await w.show()).toMatchObject({ total: 185, orderTotal: 185, paid: 190 });
    },
    T,
  );
  it(
    "a waiting payment on that draft, 19.50, confirmed, then a note",
    async () => {
      const w = await all.world("UNDELIVERED", { ...ONE, paid: [190, "DRAFT"] });
      await saved(w, 19.5, { total: 185, paid: 190, credit: 0 });
      await w.editPay(190, { status: "PAID" });
      await w.save({ A: { notes: "hello" } });
      expect(await w.show()).toMatchObject({ total: 185, orderTotal: 185, paid: 190 });
    },
    T,
  );
  it(
    "guard: a paid draft without a discount is still refused below what is paid",
    async () => {
      const lines = [{ qty: 10, price: 19, less: 0 }];
      const w = await all.world("UNDELIVERED", { lines, paid: [190] });
      await expect(w.save(to(18.5))).rejects.toMatchObject({ response: { paid: 190 } });
    },
    T,
  );

  describe("a deposit invoice an order edit turned paid", () => {
    const deposit = async (o: Opt, paid: number) => {
      const w = await all.world("UNDELIVERED", o);
      const data = { status: "SENT" as const, depositPercent: 50, sentAt: new Date() };
      await w.p.invoice.updateMany({ where: { tenantId: w.tenantId }, data });
      await w.pay(paid);
      return w;
    };
    it.each([
      ["a note", { notes: "hello" }, 220],
      ["the price back", { unitPrice: 20 }, 235],
    ])(
      "225.00 paid of 235.00, price 18.50, then %s",
      async (_n, change, total) => {
        const w = await deposit({}, 225);
        await w.edit({ A: { unitPrice: 18.5 } });
        expect(await w.show()).toMatchObject({ total: 220, orderTotal: 220 });
        await w.edit({ A: change });
        expect(await w.show()).toMatchObject({ total, orderTotal: total });
      },
      T,
    );
    it(
      "guard: without a discount the second edit is still refused",
      async () => {
        const lines = [
          { qty: 10, price: 20, less: 0 },
          { qty: 5, price: 10, less: 0 },
        ];
        const w = await deposit({ lines }, 240);
        await w.edit({ A: { unitPrice: 18.5 } });
        await expect(w.edit({ A: { notes: "hello" } })).rejects.toMatchObject({
          response: { code: "ORDER_EDIT_INVOICE_HAS_PAYMENTS" },
        });
      },
      T,
    );
  });

  describe("Adjust prices keeps the discount", () => {
    it.each([false, true])(
      "1 x 20.00 less 10.00 to 8.00 is 0.00, and back is 10.00 (every invoice of the customer: %s)",
      async (bulk) => {
        const w = await all.world("SENT", { lines: [{ qty: 1, price: 20, less: 10 }, B] });
        await w.adjust(8, { bulk });
        expect(await w.show()).toMatchObject({
          total: 45,
          invoice: ["A 1x8 less 8 = 0", "B 5x10 less 5 = 45"],
          orderTotal: 45,
        });
        await w.adjust(20, { bulk });
        expect(await w.show()).toMatchObject({
          total: 55,
          invoice: ["A 1x20 less 10 = 10", "B 5x10 less 5 = 45"],
          orderTotal: 55,
        });
      },
      T,
    );
    it.each([
      ["this invoice", {}, 188, false, 185],
      ["every invoice of the customer", {}, 188, true, 185],
      ["10 percent tax", { taxRate: "10" }, 208, false, 203.5],
    ] as Array<[string, Opt, number, boolean, number]>)(
      "part paid, price 19.50 on %s: the money above the total waits",
      async (_n, o, paid, bulk, total) => {
        const w = await sent({ ...o, paid: [paid] });
        await w.adjust(19.5, { bulk });
        expect(await w.show()).toMatchObject({ total, orderTotal: total, paid });
      },
      T,
    );
    it.each([false, true])(
      "and the invoice that is paid now takes the next price (bulk: %s)",
      async (bulk) => {
        const w = await sent({ paid: [188] });
        await w.adjust(19.5, { bulk });
        await w.adjust(20, { bulk });
        expect(await w.show()).toMatchObject({ total: 190, orderTotal: 190, paid: 188 });
      },
      T,
    );
    it(
      "guard: a paid invoice without a discount is still closed",
      async () => {
        const w = await sent({ lines: [{ qty: 10, price: 19, less: 0 }], paid: [190] });
        await w.p.invoice.updateMany({ where: { tenantId: w.tenantId }, data: { status: "PAID" } });
        await expect(w.adjust(20)).rejects.toThrow(/Cannot adjust prices on a PAID invoice/);
      },
      T,
    );
    it.each([false, true])(
      "guard: a cut below what is paid by more than the discount is still refused (bulk: %s)",
      async (bulk) => {
        const w = await sent({ paid: [188] });
        await expect(w.adjust(18.7, { bulk })).rejects.toMatchObject({
          response: { code: "PRICE_ADJUSTMENT_OVERPAYS" },
        });
        expect(await w.show()).toMatchObject({ total: 190, paid: 188 });
      },
      T,
    );
  });

  it(
    "A6 a memo of 175.00 on the line: refused at 18.00 and at 19.50, as a lower price is on master",
    async () => {
      const w = await all.world("SENT", ONE);
      await memo(w, { line: true });
      await expect(w.save(to(18))).rejects.toThrow();
      expect(await w.show()).toMatchObject({ total: 190, orderTotal: 190 });
    },
    T,
  );

  it(
    "A8 175.00 paid and not confirmed, quantity 9: 170.00, and 5.00 waits",
    async () => {
      const w = await sent({ paid: [175, "DRAFT"] });
      const { id } = (await w.order()).lineItems[0];
      await w.save({ A: { qty: 9 } }, { shippedLines: [{ orderItemId: id, answer: "CAME_BACK" }] });
      expect(await w.show()).toMatchObject({ total: 170, orderTotal: 170, paid: 175 });
    },
    T,
  );

  it(
    "A10 an undelivered order's draft with a memo tied to no line, 19.50",
    async () => {
      const w = await all.world("UNDELIVERED", ONE);
      await memo(w, { amount: 188 });
      await saved(w, 19.5, { total: 185 });
    },
    T,
  );

  it(
    "A12 175.00 of credit on the order, a driver's quantity 9",
    async () => {
      const w = await all.world("UNDELIVERED", ONE);
      await w.onRun();
      await memo(w, { order: true });
      await w.edit({ A: { qty: 9 } }, "DRIVER");
      expect(await w.show()).toMatchObject({ total: 170, orderTotal: 170 });
    },
    T,
  );

  it(
    "A13 cash on a run, after 19.50: a note, then 19.00",
    async () => {
      const w = await onRun();
      await w.save(to(19.5));
      await w.save({ A: { notes: "hello" } });
      expect(await w.show()).toMatchObject({ total: 185, paid: 190 });
      await saved(w, 19, { total: 180, paid: 190 });
    },
    T,
  );

  it(
    "A14 guard: without a discount cash on a run is still refused below what is paid",
    async () => {
      const w = await onRun({ lines: [{ qty: 10, price: 19, less: 0 }] });
      await expect(w.save(to(18.5))).rejects.toMatchObject(HELD);
      expect(await w.show()).toMatchObject({ total: 190, paid: 190 });
    },
    T,
  );

  it(
    "guard: a cut below what is paid by more than the discount is still refused",
    async () => {
      const w = await onRun();
      await expect(w.save(to(18.9))).rejects.toMatchObject(HELD);
      expect(await w.show()).toMatchObject({ total: 190, paid: 190 });
    },
    T,
  );
});
