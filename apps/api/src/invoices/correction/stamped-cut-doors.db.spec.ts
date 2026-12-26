/**
 * W-2170 (lead's ruling: tests only), real Postgres: a store-pickup line nobody counted (the system stamped the count)
 * keeps W-2172's question ("customer has them" / "never left") after its quantity is cut through each door, and "never
 * left" then puts the count and the shelf right, once. #5607's own specs seed the already-cut line and cover the answers;
 * these cover the doors that cut it.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-w2170-<run>-<n>` tenants approved by `assertTestTenant`.
 */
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
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { AnalyticsService } from "../../analytics/analytics.service";
import { describeDb } from "../../common/testing/db-spec";
import { attachLineEditModes } from "../../orders/delivered-line-facts";
import { assertCancelDeliveryStateUnderLock } from "../../orders/order-cancel-tx";
import { ReturnsService } from "../../returns/returns.service";
import { UpdateFromOrderService } from "../update-from-order";
import { buildInvoiceLedHarness } from "./testing/invoice-led-db-harness";
import { InvoiceSaleVoider, voidSaleAccepts } from "./void-sale";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let tenantSeq = 0;

interface Line {
  /** In pieces (a box or Case line: the pieces of its split). */
  qty: number;
  price: number;
  subtotal?: number;
  /** The stored delivered count; absent = none on record. */
  count?: number;
  /** false: the order wrote no stock row for it (and the shelf stays at 100). */
  booked?: false;
  boxes?: number;
  pack?: number;
  unitLabel?: string;
  /** The product's average cost. */
  cost?: number;
  /** The product of an earlier line (its index). */
  sameAs?: number;
  /** A typed charge with no product (W-2606); it goes last, so the products keep the lines' indexes. */
  charge?: true;
}
const TEN: Line = { qty: 10, price: 5 };
type Answer = "KEPT" | "CAME_BACK";

describeDb("W-2170: a stamped pickup line cut through each door, real Postgres", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  let voider: InvoiceSaleVoider;
  const createdTenantIds: string[] = [];

  async function cleanupTenant(tenantId: string): Promise<void> {
    const w = { where: { tenantId } };
    await h.prisma.regulatedSalesLedger.deleteMany(w);
    await h.prisma.auditLog.deleteMany(w);
    await h.prisma.systemConfig.deleteMany(w);
    await h.prisma.stockMovement.deleteMany(w);
    await h.prisma.deliveryMutation.deleteMany(w);
    await h.prisma.advancePayment.deleteMany(w);
    await h.prisma.invoicePayment.deleteMany(w);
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
    voider = new InvoiceSaleVoider(
      h.prisma,
      h.invoicesService,
      h.orders,
      (h.orders as any).featureConfig,
    );
  }, 120_000);

  afterAll(async () => {
    for (const tenantId of createdTenantIds) await cleanupTenant(tenantId).catch(() => undefined);
    await h?.prisma.$disconnect();
  }, 120_000);

  /** One sale with one SENT invoice billing every line. Every product starts at 100 on the shelf, less what the sale took. */
  async function seed(lines: Line[], opts: { on?: boolean; status?: string } = {}) {
    const { prisma } = h;
    tenantSeq += 1;
    const slug = assertTestTenant(`qa-w2170-${RUN}-${tenantSeq}`, "stamped-cut-doors.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `w2170 ${slug}` } })).id;
    createdTenantIds.push(tenantId);
    if (opts.on !== false) h.switchOn.add(tenantId);
    await prisma.systemConfig.create({
      data: { tenantId, key: "invoices.correctIssued", value: "true" },
    });
    const user = async (tag: string, role: string) =>
      (
        await prisma.user.create({
          data: {
            email: `${tag}-${slug}@example.invalid`,
            username: `${tag}-${slug}`,
            role: role as any,
            tenantId,
          },
        })
      ).id;
    const customer = await prisma.customer.create({
      data: {
        userId: await user("c", "CUSTOMER"),
        businessName: "Acme Retail",
        contactName: "Tester",
        tenantId,
      },
    });
    const status = opts.status ?? "DELIVERED";
    const sub = (l: Line) => l.subtotal ?? l.qty * l.price;
    const total = lines.reduce((s, l) => s + sub(l), 0);
    const order = await prisma.order.create({
      data: { customerId: customer.id, status: status as any, subtotal: total, total, tenantId },
    });
    const products: string[] = [];
    const ids: string[] = [];
    for (const [n, l] of lines.entries()) {
      const productId = l.charge
        ? null
        : l.sameAs != null
          ? products[l.sameAs]
          : (
              await prisma.product.create({
                data: {
                  name: `P${n} ${slug}`,
                  unit: "ea",
                  pricePerUnit: l.price,
                  currentStock: 100,
                  ...(l.cost ? { averageCost: l.cost } : {}),
                  tenantId,
                  ...(l.pack ? { unitsPerBox: l.pack } : {}),
                },
              })
            ).id;
      if (productId) products.push(productId);
      const split = l.boxes ? { boxes: l.boxes, pieces: 0, unitsPerBox: l.pack } : {};
      const li = await prisma.orderItem.create({
        data: {
          tenantId,
          orderId: order.id,
          productId,
          position: n,
          status: "DELIVERED",
          qty: l.qty,
          deliveredQty: l.count ?? 0,
          invoicedQty: l.qty,
          unitPrice: l.price,
          subtotal: sub(l),
          unitLabel: l.unitLabel,
          ...(l.charge ? { name: "Delivery" } : {}),
          ...split,
        },
      });
      ids.push(li.id);
      if (productId && l.booked !== false)
        await h.bookSale(tenantId, order.id, [
          { productId, qty: l.pack && !l.boxes ? l.qty * l.pack : l.qty },
        ]);
    }
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderId: order.id,
        invoiceNumber: `INV-W2170-${RUN}-${tenantSeq}`,
        status: "SENT",
        subtotal: total,
        total,
        items: {
          create: lines.map((l, n) => ({
            tenantId,
            orderItemId: ids[n],
            productId: products[n],
            description: `P${n}`,
            qty: l.qty,
            unitPrice: l.price,
            subtotal: sub(l),
            unitLabel: l.unitLabel,
            ...(l.boxes ? { boxes: l.boxes, pieces: 0, unitsPerBox: l.pack } : {}),
          })),
        } as any,
      },
    });
    const admin = await user("a", "TENANT_ADMIN");
    const operator = await user("o", "OPERATOR");
    const principal = (role: "TENANT_ADMIN" | "OPERATOR" = "TENANT_ADMIN") =>
      ({
        sub: role === "OPERATOR" ? operator : admin,
        username: `${role}-${slug}`,
        role,
        status: "ACTIVE",
        forcePasswordChange: false,
        tenantId,
        tenantSlug: slug,
      }) as JwtPayload;
    const baseline = await prisma.stockMovement.count({ where: { tenantId } });
    return { tenantId, order, ids, products, invoice, principal, baseline };
  }
  type Seeded = Awaited<ReturnType<typeof seed>>;

  /** The invoice's lines as the edit screen sends them back, `change` applied by line index (null: taken off). */
  async function body(
    s: Seeded,
    change: Record<number, Record<string, unknown> | null>,
    answers?: Record<number, Answer>,
  ) {
    const rows = await h.prisma.invoiceItem.findMany({ where: { invoiceId: s.invoice.id } });
    const inv = await h.prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice.id } });
    return {
      expectedUpdatedAt: inv.updatedAt.toISOString(),
      items: rows.flatMap((r) => {
        const c = change[s.ids.indexOf(r.orderItemId!)];
        if (c === null) return [];
        return [
          {
            id: r.id,
            productId: r.productId ?? undefined,
            description: r.description,
            qty: r.unitLabel ? r.boxes : Number(r.qty),
            unitPrice: Number(r.unitPrice),
            ...(r.unitLabel
              ? { unitLabel: r.unitLabel }
              : r.boxes != null
                ? { boxes: r.boxes, pieces: r.pieces }
                : {}),
            ...c,
          },
        ];
      }),
      ...(answers
        ? {
            shippedLines: Object.entries(answers).map(([n, answer]) => ({
              orderItemId: s.ids[Number(n)],
              answer,
            })),
          }
        : {}),
    };
  }
  const as = <T>(s: Seeded, fn: () => Promise<T>) => h.tenantCtx.run(s.tenantId, fn);
  type Change = Parameters<typeof body>[1];
  const save = async (
    s: Seeded,
    change: Change,
    answers?: Record<number, Answer>,
    role?: "OPERATOR",
  ) => {
    const dto = await body(s, change, answers);
    return as(s, () => h.invoicesService.update(s.invoice.id, dto as any, s.principal(role)));
  };
  const preview = async (s: Seeded, change: Change, answers?: Record<number, Answer>) => {
    const { expectedUpdatedAt: _t, ...dto } = await body(s, change, answers);
    return as(s, () => h.invoicesService.previewEdit(s.invoice.id, dto as any, s.principal())).then(
      (p: any) => p.saleEdit,
    );
  };
  const voidIt = (s: Seeded, answers: Record<number, Answer> = {}, more: object = {}) =>
    as(s, () =>
      voider.voidSale(
        s.invoice.id,
        {
          reason: "test",
          ...more,
          shippedLines: Object.entries(answers).map(([n, answer]) => ({
            orderItemId: s.ids[Number(n)],
            answer,
          })),
        } as any,
        s.principal(),
      ),
    );
  const refusal = async (p: Promise<unknown>): Promise<any> => {
    try {
      await p;
    } catch (e: any) {
      if (!e.getResponse) throw e;
      return { status: e.getStatus(), ...e.getResponse() };
    }
    return "NO_REFUSAL";
  };
  /** Everything a case checks: the new stock rows, the shelf and the count per line, and the invoice total to the cent. */
  const state = async (s: Seeded) => {
    const moved = await h.prisma.stockMovement.findMany({
      where: { tenantId: s.tenantId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    const items = await h.prisma.orderItem.findMany({
      where: { orderId: s.order.id },
      orderBy: { position: "asc" },
    });
    const shelf: number[] = [];
    for (const id of s.products)
      shelf.push(
        Number((await h.prisma.product.findUniqueOrThrow({ where: { id } })).currentStock),
      );
    const inv = await h.prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice.id } });
    return {
      rows: moved.slice(s.baseline).map((m) => Number(m.quantity)),
      shelf,
      counts: items.slice(0, s.ids.length).map((l) => Number(l.deliveredQty)),
      total: Number(inv.total).toFixed(2),
    };
  };

  /** The new stock rows with their cost, and the profit card (the app's own reader). */
  const costs = async (s: Seeded) => {
    const moved = await h.prisma.stockMovement.findMany({
      where: { tenantId: s.tenantId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    const analytics = new AnalyticsService(
      h.prisma,
      { hasAddon: async () => false } as any,
      {} as any,
      {} as any,
    );
    const { revenue, cogs, grossProfit } = await as(s, () => analytics.getGrossMarginTrend());
    return {
      rows: moved.slice(s.baseline).map((m) => [Number(m.quantity), Number(m.unitCost)]),
      revenue,
      cogs,
      grossProfit,
    };
  };

  /** 40 handed over at pickup (stamped, no delivery rows), shelf 100 - 40 = 60; the cut is to 6. */
  const STAMPED: Line = { qty: 40, price: 2, count: 40 };
  const invoiceTo = (s: Seeded, status: "DRAFT" | "SENT") =>
    h.prisma.invoice.update({ where: { id: s.invoice.id }, data: { status } });
  const lineOf = (id: string) => h.prisma.orderItem.findUniqueOrThrow({ where: { id } });
  const reopen = (s: Seeded) =>
    h.prisma.order.update({ where: { id: s.order.id }, data: { status: "CONFIRMED" } });

  /** What the order page is told: the line's figures and the mode `StampedLineAnswers` reads. */
  async function asked(s: Seeded, i = 0) {
    const order: any = await h.prisma.order.findUniqueOrThrow({
      where: { id: s.order.id },
      include: { lineItems: true },
    });
    await as(s, () => attachLineEditModes(h.orders, order, s.principal()));
    const l = order.lineItems.find((x: any) => x.id === s.ids[i]);
    return {
      status: l.status,
      qty: Number(l.qty),
      delivered: Number(l.deliveredQty),
      mode: l.lineEditMode,
      why: l.lockedReason,
      basis: l.correctionBasis,
    };
  }
  const QUESTION = { qty: 6, delivered: 40, mode: "CORRECT", basis: "NONE" };
  const REOPEN = { qty: 6, delivered: 40, mode: "LOCKED", why: "REOPEN_FIRST" };

  const orderEdit = (s: Seeded, item: Record<string, unknown>) =>
    as(s, () =>
      h.orders.updateOrderItems(
        s.order.id,
        { replaceAll: false, items: [item] } as any,
        s.principal(),
      ),
    );
  /** "Never left, put back in stock", twice: count 40 to 6 and +34 on the shelf, once. */
  async function neverLeft(s: Seeded) {
    const item = {
      id: s.ids[0],
      deliveredTo: 6,
      correctDelivered: true,
      deliveredReason: "Counted at the counter",
    };
    await orderEdit(s, item);
    await orderEdit(s, item);
    expect(Number((await lineOf(s.ids[0])).deliveredQty)).toBe(6);
    expect((await state(s)).shelf[0]).toBe(94);
  }
  /** A non-invoice-led pickup order: DELIVERED says reopen first, reopened it asks, and "never left" works. */
  async function askedThenAnswered(s: Seeded) {
    expect(await asked(s)).toMatchObject(REOPEN);
    await reopen(s);
    expect(await asked(s)).toMatchObject(QUESTION);
    expect((await state(s)).shelf[0]).toBe(60);
    await neverLeft(s);
  }

  // --- the order screen -------------------------------------------------------------------------------------------------

  it.each(["DELIVERED", "CONFIRMED"])(
    "order edit on a %s order: a cut with no answer is refused and the stamp stays",
    async (status) => {
      const s = await seed([STAMPED], { on: false, status });
      expect(await refusal(orderEdit(s, { id: s.ids[0], qty: 6 }))).toMatchObject({ status: 409 });
      expect(await state(s)).toMatchObject({ rows: [], shelf: [60], counts: [40] });
    },
    90_000,
  );

  // --- the invoice, on a business that is not invoice-led ---------------------------------------------------------------

  it("draft invoice cut: the order follows and the question is still there", async () => {
    const s = await seed([STAMPED], { on: false });
    await invoiceTo(s, "DRAFT");
    await save(s, { 0: { qty: 6 } });
    await askedThenAnswered(s);
  }, 90_000);

  it("sent invoice: it cannot cut the line at all, so the stamp is untouched", async () => {
    const s = await seed([STAMPED], { on: false });
    expect(await refusal(save(s, { 0: { qty: 6 } }))).toMatchObject({
      status: 409,
      code: "INVOICE_EDIT_REFUSED",
    });
    expect(await state(s)).toMatchObject({ rows: [], shelf: [60], counts: [40] });
    expect(Number((await lineOf(s.ids[0])).qty)).toBe(40);
  }, 90_000);

  it("draft invoice cut, voided and made again: the question is still there", async () => {
    const s = await seed([STAMPED], { on: false });
    await invoiceTo(s, "DRAFT");
    await save(s, { 0: { qty: 6 } });
    await as(s, () => h.invoicesService.voidInvoice(s.invoice.id, s.principal()));
    await as(s, () => h.invoicesService.createInvoiceFromOrder(s.order.id));
    await askedThenAnswered(s);
  }, 90_000);

  it("a line taken off the draft invoice: its stamp is not left without a question", async () => {
    const s = await seed([STAMPED, { qty: 5, price: 2, count: 5 }], { on: false });
    await invoiceTo(s, "DRAFT");
    await save(s, { 0: null });
    const l = await lineOf(s.ids[0]);
    // either the goods are back on the shelf, or the line still carries the question
    const shelf = (await state(s)).shelf[0];
    if (shelf !== 100) {
      await reopen(s);
      const q = await asked(s);
      expect({ ...q, stamp: Number(l.deliveredQty), shelf }).toMatchObject({
        status: expect.not.stringMatching("CANCELLED"),
        mode: "CORRECT",
        basis: "NONE",
      });
    }
  }, 90_000);

  // --- the sent invoice of an invoice-led sale --------------------------------------------------------------------------

  it("invoice-led, no answer: refused, nothing written", async () => {
    const s = await seed([STAMPED]);
    expect(await refusal(save(s, { 0: { qty: 6 } }))).toMatchObject({ status: 409 });
    expect(await state(s)).toMatchObject({ rows: [], shelf: [60], counts: [40] });
  }, 90_000);

  it("invoice-led, kept: the question is still there and never left works", async () => {
    const s = await seed([STAMPED]);
    await save(s, { 0: { qty: 6 } }, { 0: "KEPT" });
    expect(await asked(s)).toMatchObject(QUESTION);
    expect((await state(s)).shelf[0]).toBe(60);
    await neverLeft(s);
  }, 90_000);

  it("invoice-led, came back: count and shelf are right at once, so nothing is asked", async () => {
    const s = await seed([STAMPED]);
    await save(s, { 0: { qty: 6 } }, { 0: "CAME_BACK" });
    await save(s, { 0: { qty: 6 } }, { 0: "CAME_BACK" });
    expect(await asked(s)).toMatchObject({ qty: 6, delivered: 6 });
    expect((await state(s)).shelf[0]).toBe(94);
  }, 90_000);

  // W-2581: pieces an earlier edit kept stay with the customer; "came back" on the void returns only what is still billed.
  it.each([
    ["KEPT", 60],
    ["CAME_BACK", 66],
  ] as const)(
    "invoice-led, void after a kept cut, %s: the sale is cancelled and the shelf matches the answer",
    async (answer, shelf) => {
      const s = await seed([STAMPED]);
      await save(s, { 0: { qty: 6 } }, { 0: "KEPT" });
      await voidIt(s, { 0: answer });
      expect((await state(s)).shelf[0]).toBe(shelf);
    },
    90_000,
  );

  // --- the fix: a line taken off the draft stays at 0, with its question ------------------------------------------------

  async function takenOff() {
    const s = await seed([STAMPED, { qty: 5, price: 2, count: 5 }], { on: false });
    await invoiceTo(s, "DRAFT");
    await save(s, { 0: null });
    return s;
  }
  /** The fix's state, set by hand so the answers can be proven before the fix is in (a no-op once it is). */
  const atZero = (s: Seeded) =>
    h.prisma.orderItem.update({
      where: { id: s.ids[0] },
      data: { status: "DELIVERED", qty: 0, subtotal: 0, invoicedQty: 0 },
    });
  const money = async (s: Seeded) => {
    const o = await h.prisma.order.findUniqueOrThrow({ where: { id: s.order.id } });
    const inv = await h.prisma.invoice.findMany({
      where: { tenantId: s.tenantId },
      include: { items: true },
      orderBy: { createdAt: "asc" },
    });
    return {
      order: [Number(o.subtotal).toFixed(2), Number(o.tax).toFixed(2), Number(o.total).toFixed(2)],
      invoices: inv.map((i) => ({
        status: i.status,
        total: Number(i.total).toFixed(2),
        tax: Number(i.taxAmount).toFixed(2),
        lines: i.items.map((it) => Number(it.qty)).sort((a, b) => a - b),
      })),
    };
  };
  const line0 = async (s: Seeded) => {
    const l = await lineOf(s.ids[0]);
    return { status: l.status, qty: Number(l.qty), delivered: Number(l.deliveredQty) };
  };
  const answer0 = (s: Seeded, a: Record<string, unknown>) =>
    orderEdit(s, { id: s.ids[0], deliveredReason: "Counted at the counter", ...a });

  // Today's answer at 0: the repeat and the raise are refused and move nothing (the screen offers neither).
  it("never left at 0: all 40 go back once; a repeat and a raise are refused", async () => {
    const s = await takenOff();
    await atZero(s);
    await reopen(s);
    expect(await asked(s)).toMatchObject({ qty: 0, delivered: 40, mode: "CORRECT", basis: "NONE" });
    const before = await money(s);
    await answer0(s, { deliveredTo: 0 });
    for (const deliveredTo of [0, 40]) {
      expect(await refusal(answer0(s, { deliveredTo }))).toMatchObject({
        status: 409,
        message: "This line has no delivered quantity on record.",
      });
      expect(await line0(s)).toMatchObject({ qty: 0, delivered: 0 });
      expect((await state(s)).shelf).toEqual([100, 95]);
      expect(await money(s)).toEqual(before);
    }
  }, 90_000);

  it("customer has them at 0: the count and the money stay; its undo works, saved twice too", async () => {
    const s = await takenOff();
    await atZero(s);
    await reopen(s);
    const before = await money(s);
    for (const customerHas of [true, true, false, true]) {
      await answer0(s, { customerHas });
      expect(await line0(s)).toMatchObject({ qty: 0, delivered: 40 });
      expect((await state(s)).shelf).toEqual([60, 95]);
      expect(await money(s)).toEqual(before);
    }
  }, 90_000);

  it("customer has them, then the invoice is voided: the answer can still be undone", async () => {
    const s = await takenOff();
    await atZero(s);
    await reopen(s);
    await answer0(s, { customerHas: true });
    await as(s, () => h.invoicesService.voidInvoice(s.invoice.id, s.principal()));
    console.log("CMP-UNDO|" + JSON.stringify({ asked: await asked(s), line: await line0(s) }));
    await answer0(s, { customerHas: false });
    expect(await line0(s)).toMatchObject({ qty: 0, delivered: 40 });
    expect((await state(s)).shelf).toEqual([60, 95]);
    // the line at 0 is never billed, whatever its count says
    await answer0(s, { customerHas: true });
    await as(s, () => h.invoicesService.createInvoiceFromOrder(s.order.id));
    const after = await money(s);
    expect(after.invoices.filter((i) => i.status !== "VOID").map((i) => i.lines)).toEqual([[5]]);
  }, 90_000);

  it("never left at 0: a line with no such record refuses the raise", async () => {
    const s = await takenOff();
    await h.prisma.orderItem.update({ where: { id: s.ids[0] }, data: { deliveredQty: 0 } });
    await reopen(s);
    expect(await refusal(answer0(s, { deliveredTo: 40 }))).toMatchObject({ status: 409 });
    expect((await state(s)).shelf).toEqual([60, 95]);
  }, 90_000);

  // The 40 can come back once, whichever comes first.
  const returns = () => h.module.get(ReturnsService);
  const returnAll = (s: Seeded, qty: number) =>
    as(s, () =>
      returns().create(
        {
          orderId: s.order.id,
          reason: "EXCESS_ORDER",
          items: [{ productId: s.products[0], orderItemId: s.ids[0], qty, restock: true }],
        },
        s.principal().sub,
        "TENANT_ADMIN",
      ),
    );

  it("return 40 and receive it, then never left: refused, the shelf stays 100", async () => {
    const s = await takenOff();
    const r: any = await returnAll(s, 40);
    await as(s, () => returns().approve(r.id));
    await as(s, () => returns().receive(r.id, s.principal().sub, { restock: true }));
    expect((await state(s)).shelf[0]).toBe(100);
    expect(await refusal(returnAll(s, 1))).toMatchObject({ status: 400 });
    await reopen(s);
    expect(await refusal(answer0(s, { deliveredTo: 0 }))).toMatchObject({ status: 409 });
    expect((await state(s)).shelf[0]).toBe(100);
  }, 90_000);

  it("never left, then return 40: refused, the shelf stays 100", async () => {
    const s = await takenOff();
    await reopen(s);
    await answer0(s, { deliveredTo: 0 });
    await h.prisma.order.update({ where: { id: s.order.id }, data: { status: "DELIVERED" } });
    expect(await refusal(returnAll(s, 40))).toMatchObject({ status: 400 });
    expect((await state(s)).shelf[0]).toBe(100);
  }, 90_000);

  /** Each action after the line is taken off; printed, so the run before the fix is the master column. */
  const patch = (s: Seeded, dto: object) =>
    as(s, () => h.orders.updateOrderItems(s.order.id, dto as any, s.principal()));
  const status = (s: Seeded, to: string) =>
    as(s, () => h.orders.changeStatus(s.order.id, { status: to } as any, s.principal()));
  const voidDraft = (s: Seeded) =>
    as(s, () => h.invoicesService.voidInvoice(s.invoice.id, s.principal()));
  const giveBack = (s: Seeded, i: number) =>
    as(s, () =>
      h.module.get(ReturnsService).create(
        {
          orderId: s.order.id,
          reason: "DAMAGED",
          items: [{ productId: s.products[i], orderItemId: s.ids[i], qty: 1 }],
        },
        s.principal().sub,
        "TENANT_ADMIN",
      ),
    );
  const ACTIONS: [string, (s: Seeded) => Promise<unknown>][] = [
    ["send the draft", (s) => as(s, () => h.invoicesService.send(s.invoice.id))],
    ["note-only save, order", (s) => patch(s, { replaceAll: false, items: [], orderNotes: "x" })],
    [
      "note-only save, reopened",
      async (s) => {
        await reopen(s);
        await patch(s, { replaceAll: false, items: [], orderNotes: "x" });
      },
    ],
    [
      "change the other line, reopened",
      async (s) => {
        await reopen(s);
        await patch(s, {
          replaceAll: false,
          items: [{ id: s.ids[1], qty: 4, correctDelivered: true }],
        });
      },
    ],
    [
      "note-only save, draft invoice",
      async (s) => {
        const dto = await body(s, {});
        await as(s, () =>
          h.invoicesService.update(s.invoice.id, { ...dto, notes: "x" } as any, s.principal()),
        );
      },
    ],
    ["void the draft", voidDraft],
    ["cancel the order", (s) => status(s, "CANCELLED")],
    [
      "cancel the order, reopened",
      async (s) => {
        await reopen(s);
        await status(s, "CANCELLED");
      },
    ],
    [
      "update from order",
      async (s) => {
        const svc = new UpdateFromOrderService(h.prisma, h.invoicesService);
        const p: any = await as(s, () => svc.preview(s.invoice.id));
        await as(s, () =>
          svc.apply(
            s.invoice.id,
            {
              choices: {},
              expectedUpdatedAt: p.updatedAt,
              expectedNewTotal: p.newInvoiceTotal,
              expectedOrderTotal: p.orderTotalAfter,
            },
            s.principal().sub,
          ),
        );
      },
    ],
    ["return 1 of the line taken off", (s) => giveBack(s, 0)],
    ["return 1 of the other line", (s) => giveBack(s, 1)],
    [
      "void, then generate invoice",
      async (s) => {
        await voidDraft(s);
        await as(s, () => h.invoicesService.createInvoiceFromOrder(s.order.id));
      },
    ],
    [
      "counter pickup (reopened, handed over)",
      async (s) => {
        await reopen(s);
        await status(s, "DELIVERED");
      },
    ],
  ];

  it.each(ACTIONS)(
    "compare with master: %s",
    async (name, act) => {
      const s = await takenOff();
      let result = "ok";
      try {
        await act(s);
      } catch (e: any) {
        result = `${e.getStatus?.() ?? "ERR"} ${e.getResponse?.()?.message ?? e.message}`
          .replace(/\s+/g, " ")
          .slice(0, 160);
      }
      const shelf = (await state(s)).shelf;
      console.log(
        "CMP|" +
          JSON.stringify({ name, result, shelf, line0: await line0(s), ...(await money(s)) }),
      );
    },
    90_000,
  );
});
