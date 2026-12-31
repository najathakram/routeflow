/**
 * W-2598 (ruling 4 of the invoice-only decision), real Postgres: on an invoice-led DELIVERED sale a line with no delivered
 * count counts as delivered in full at the billed quantity. It is asked kept or came back like any other line, the answer
 * says the count comes from the invoice, and "came back" returns what the line booked, with or without stock rows of its own.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-w2598-<run>-<n>` tenants approved by `assertTestTenant`;
 * `afterAll` deletes exactly the tenants this run created, in FK order.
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

describeDb("W-2598: an old sale with no delivered count, real Postgres", () => {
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
    const slug = assertTestTenant(`qa-w2598-${RUN}-${tenantSeq}`, "old-delivered-count.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `w2598 ${slug}` } })).id;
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
        invoiceNumber: `INV-W2598-${RUN}-${tenantSeq}`,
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

  // --- the sale edit from the invoice, and its preview --------------------------------------------------------------------

  it("a cut is asked, both answers are priced and the line says its count comes from the invoice", async () => {
    const s = await seed([TEN]);
    const p = await preview(s, { 0: { qty: 8 } });
    expect(p.shippedCuts).toEqual([
      {
        orderItemId: s.ids[0],
        description: "P0",
        delivered: 10,
        qtyBefore: 10,
        qtyAfter: 8,
        countFromInvoice: true,
      },
    ]);
    expect(p.byAnswer.KEPT).toMatchObject({ wouldRefuse: null, totalAfter: 40, stock: [] });
    expect(p.byAnswer.CAME_BACK).toMatchObject({
      wouldRefuse: null,
      totalAfter: 40,
      stock: [{ productId: s.products[0], pieces: 2 }],
    });
    expect(await refusal(save(s, { 0: { qty: 8 } }))).toMatchObject({
      status: 409,
      code: "LINE_ALREADY_DELIVERED",
    });
    // the preview and the refused save wrote nothing, the count included
    expect(await state(s)).toEqual({ rows: [], shelf: [90], counts: [0], total: "50.00" });
  }, 90_000);

  it("a line with a count is asked as today, with no flag", async () => {
    const s = await seed([{ ...TEN, count: 10 }]);
    const p = await preview(s, { 0: { qty: 8 } });
    expect(p.shippedCuts).toHaveLength(1);
    expect(p.shippedCuts[0]).not.toHaveProperty("countFromInvoice");
  }, 90_000);

  it("cut 10 to 8, came back: 2 on the shelf once, the same save twice moves nothing more, a void puts back the other 8", async () => {
    const s = await seed([TEN]);
    await save(s, { 0: { qty: 8 } }, { 0: "CAME_BACK" });
    const after = { rows: [2], shelf: [92], counts: [8], total: "40.00" };
    expect(await state(s)).toEqual(after);
    await save(s, { 0: { qty: 8 } }, { 0: "CAME_BACK" });
    expect(await state(s)).toEqual(after);
    const p = await preview(s, { 0: { qty: 6 } });
    expect(p.shippedCuts[0]).not.toHaveProperty("countFromInvoice"); // the count is real now
    await voidIt(s, { 0: "CAME_BACK" });
    expect(await state(s)).toMatchObject({ rows: [2, 8], shelf: [100] });
  }, 90_000);

  it.each([
    ["no count", {}],
    ["a count", { count: 10 }],
  ])(
    "cut 10 to 8, kept, %s: shelf and cost rows stay, the bill drops, the count is the full 10",
    async (_t, has) => {
      const s = await seed([{ ...TEN, ...has, cost: 3 }]);
      await save(s, { 0: { qty: 8 } }, { 0: "KEPT" });
      expect(await state(s)).toEqual({ rows: [], shelf: [90], counts: [10], total: "40.00" });
      expect(await costs(s)).toEqual({ rows: [], revenue: 40, cogs: 24, grossProfit: 16 });
    },
    90_000,
  );

  it("taken off, came back and kept: 10 on the shelf, or none", async () => {
    const back = await seed([TEN, TEN]);
    await save(back, { 0: null }, { 0: "CAME_BACK" });
    expect(await state(back)).toEqual({
      rows: [10],
      shelf: [100, 90],
      counts: [0, 0],
      total: "50.00",
    });
    const kept = await seed([TEN, TEN]);
    await save(kept, { 0: null }, { 0: "KEPT" });
    expect(await state(kept)).toEqual({
      rows: [],
      shelf: [90, 90],
      counts: [10, 0],
      total: "50.00",
    });
  }, 90_000);

  it("a raise asks nothing and takes only the extra 2; the line the save leaves alone keeps no count", async () => {
    const s = await seed([TEN, TEN]);
    const p = await preview(s, { 0: { qty: 12 } });
    expect(p.shippedCuts).toEqual([]);
    await save(s, { 0: { qty: 12 } });
    expect(await state(s)).toEqual({
      rows: [-2],
      shelf: [88, 90],
      counts: [12, 0],
      total: "110.00",
    });
  }, 90_000);

  it("a price change asks nothing, moves nothing and writes no count; a later cut is still asked", async () => {
    const s = await seed([TEN]);
    await save(s, { 0: { unitPrice: 6 } });
    expect(await state(s)).toEqual({ rows: [], shelf: [90], counts: [0], total: "60.00" });
    expect((await preview(s, { 0: { qty: 8 } })).shippedCuts).toMatchObject([
      { delivered: 10, countFromInvoice: true },
    ]);
  }, 90_000);

  it("a note change writes no count", async () => {
    const s = await seed([TEN]);
    await save(s, { 0: { notes: "left at the back door" } });
    expect(await state(s)).toEqual({ rows: [], shelf: [90], counts: [0], total: "50.00" });
  }, 90_000);

  it("a mixed sale in one save: counted came back, uncounted kept, uncounted came back, uncounted untouched", async () => {
    const s = await seed([{ ...TEN, count: 10 }, TEN, TEN, TEN]);
    await save(
      s,
      { 0: { qty: 7 }, 1: { qty: 6 }, 2: { qty: 5 } },
      { 0: "CAME_BACK", 1: "KEPT", 2: "CAME_BACK" },
    );
    const now = await state(s);
    expect([...now.rows].sort()).toEqual([3, 5]);
    expect(now).toMatchObject({
      shelf: [93, 90, 95, 90],
      counts: [7, 10, 5, 0],
      total: "140.00",
    });
  }, 90_000);

  // --- goods no stock row accounts for: what the line booked goes back ------------------------------------------------------------------

  it("a sale loaded by a script that never took stock (no app path makes one): came back is priced, saved and voided at the booked figure", async () => {
    const s = await seed([{ ...TEN, booked: false }]);
    const p = await preview(s, { 0: { qty: 8 } });
    expect(p.byAnswer.CAME_BACK).toMatchObject({
      wouldRefuse: null,
      stock: [{ productId: s.products[0], pieces: 2 }],
    });
    await save(s, { 0: { qty: 8 } }, { 0: "CAME_BACK" });
    expect(await state(s)).toEqual({ rows: [2], shelf: [102], counts: [8], total: "40.00" });
    await voidIt(s, { 0: "CAME_BACK" });
    expect(await state(s)).toMatchObject({ rows: [2, 8], shelf: [110] });
  }, 90_000);

  // --- boxes, a named unit, part of a piece -------------------------------------------------------------------------------

  it("boxes of 12, 3 to 2: 12 pieces come back", async () => {
    const s = await seed([{ qty: 36, price: 24, subtotal: 72, boxes: 3, pack: 12 }]);
    await save(s, { 0: { qty: 24, boxes: 2, pieces: 0 } }, { 0: "CAME_BACK" });
    expect(await state(s)).toEqual({ rows: [12], shelf: [76], counts: [24], total: "48.00" });
  }, 90_000);

  it("a Case line, 3 to 2: 24 pieces come back", async () => {
    const cases: Line = {
      qty: 72,
      price: 24,
      subtotal: 72,
      boxes: 3,
      pack: 24,
      unitLabel: "Case",
    };
    const s = await seed([cases]);
    await save(s, { 0: { qty: 2 } }, { 0: "CAME_BACK" });
    expect(await state(s)).toEqual({ rows: [24], shelf: [52], counts: [48], total: "48.00" });
  }, 90_000);

  it("a boxed line stored in boxes (no split): the live pack sizes the return", async () => {
    const s = await seed([{ qty: 3, price: 24, pack: 12 }]);
    await save(s, { 0: { qty: 1 } }, { 0: "CAME_BACK" });
    expect(await state(s)).toEqual({ rows: [24], shelf: [88], counts: [1], total: "24.00" });
  }, 90_000);

  it("2.5 to 1.5: 1 comes back", async () => {
    const s = await seed([{ qty: 2.5, price: 4 }]);
    await save(s, { 0: { qty: 1.5 } }, { 0: "CAME_BACK" });
    expect(await state(s)).toEqual({ rows: [1], shelf: [98.5], counts: [1.5], total: "6.00" });
  }, 90_000);

  // --- void sale ----------------------------------------------------------------------------------------------------------

  it("void: offered, asked with the lines counted from the invoice, came back returns 10 and 10, kept returns none", async () => {
    const s = await seed([{ ...TEN, count: 10 }, TEN, TEN]);
    expect(
      await as(s, () =>
        voidSaleAccepts(
          (h.orders as any).featureConfig,
          s.tenantId,
          h.prisma.forTenant(),
          s.invoice as any,
        ),
      ),
    ).toBe(true);
    expect(await refusal(voidIt(s))).toMatchObject({
      status: 409,
      code: "INVOICE_VOID_SALE_ANSWER_MISSING",
      orderItemIds: s.ids,
      countFromInvoice: [s.ids[1], s.ids[2]],
    });
    expect(await state(s)).toMatchObject({ rows: [], counts: [10, 0, 0] });
    await voidIt(s, { 0: "KEPT", 1: "CAME_BACK", 2: "CAME_BACK" });
    const now = await state(s);
    expect(now).toMatchObject({ rows: [10, 10], shelf: [90, 100, 100], counts: [10, 0, 0] });
  }, 90_000);

  it("void of a sale with no count on any line: kept writes the count and moves nothing", async () => {
    const kept = await seed([TEN]);
    await voidIt(kept, { 0: "KEPT" });
    expect(await state(kept)).toMatchObject({ rows: [], shelf: [90], counts: [10] });
  }, 90_000);

  it("void after a line was taken off as kept: came back has nothing left to return, so its 10 stay kept", async () => {
    const s = await seed([TEN, TEN]);
    await save(s, { 0: null }, { 0: "KEPT" });
    await voidIt(s, { 0: "CAME_BACK", 1: "KEPT" });
    expect(await state(s)).toMatchObject({ rows: [], shelf: [90, 90], counts: [10, 10] }); // was [0, 10]
    // the same line alone on the sale. No save makes it today (ORDER_EDIT_EMPTIES_INVOICE), so the row is set by hand
    const only = await seed([TEN]);
    const kept = { qty: 0, subtotal: 0, deliveredQty: 10 };
    await h.prisma.orderItem.update({ where: { id: only.ids[0] }, data: kept });
    expect(await refusal(voidIt(only, { 0: "CAME_BACK" }))).toBe("NO_REFUSAL"); // was ORDER_DELIVERY_QUANTITIES_MISSING
    expect(await state(only)).toMatchObject({ rows: [], shelf: [90], counts: [10] });
  }, 90_000);

  // W-2606: a charge has no goods. Its figure still comes from the invoice, so its own edits aren't refused as uncounted.
  const FOUR: Line = { qty: 4, price: 5 };
  const DELIVERY: Line = { qty: 1, price: 5, charge: true };

  it("4 pieces and a delivery charge of 5.00: Void sale asks about the pieces only, 4 go back, nothing for the charge", async () => {
    const s = await seed([FOUR, DELIVERY]);
    expect(await refusal(voidIt(s))).toMatchObject({
      code: "INVOICE_VOID_SALE_ANSWER_MISSING",
      orderItemIds: [s.ids[0]],
      countFromInvoice: [s.ids[0]],
    });
    await voidIt(s, { 0: "CAME_BACK" });
    expect(await state(s)).toMatchObject({ rows: [4], shelf: [100], counts: [0, 0] }); // W-2711: a voided sale leaves the charge undelivered
  }, 90_000);

  it("the same sale edited: a cut asks about the pieces only; the charge changes or comes off with no question and no stock", async () => {
    const s = await seed([FOUR, { ...DELIVERY, qty: 3 }]);
    const p = await preview(s, { 0: { qty: 3 }, 1: { qty: 1 } });
    expect(p.shippedCuts.map((c: any) => c.orderItemId)).toEqual([s.ids[0]]);
    await save(s, { 1: { unitPrice: 6 } });
    await save(s, { 1: { qty: 1 } });
    expect(await state(s)).toMatchObject({ rows: [], shelf: [96], total: "26.00" });
    await save(s, { 1: null });
    expect(await state(s)).toMatchObject({ rows: [], shelf: [96], total: "20.00" });
  }, 90_000);

  it("the pieces came back in an edit and only the charge is left: Void sale asks nothing and goes through", async () => {
    const s = await seed([FOUR, DELIVERY]);
    await save(s, { 0: null }, { 0: "CAME_BACK" });
    expect(await state(s)).toMatchObject({ rows: [4], shelf: [100], total: "5.00" });
    expect(await refusal(voidIt(s))).toBe("NO_REFUSAL"); // was ORDER_DELIVERY_QUANTITIES_MISSING
    expect(await state(s)).toMatchObject({ rows: [4], shelf: [100] });
  }, 90_000);

  // --- the order page -----------------------------------------------------------------------------------------------------

  it("the order page is told it may correct the line, and its came-back cut returns 2", async () => {
    const s = await seed([TEN]);
    const read = () =>
      h.prisma.order.findUniqueOrThrow({
        where: { id: s.order.id },
        include: { lineItems: true },
      });
    const order: any = await read();
    await as(s, () => attachLineEditModes(h.orders, order, s.principal()));
    expect(order.lineItems[0]).toMatchObject({ lineEditMode: "CORRECT" });
    expect(Number(order.lineItems[0].deliveredQty)).toBe(0); // the read says what is stored
    const edit = (item: Record<string, unknown>) =>
      as(s, () =>
        h.orders.updateOrderItems(
          s.order.id,
          { replaceAll: false, items: [{ id: s.ids[0], ...item }] },
          s.principal(),
        ),
      );
    expect(await refusal(edit({ qty: 8 }))).toMatchObject({
      status: 409,
      code: "LINE_ALREADY_DELIVERED",
    });
    await edit({ qty: 8, correctDelivered: true });
    expect(await state(s)).toEqual({ rows: [2], shelf: [92], counts: [8], total: "40.00" });
  }, 90_000);

  // --- who is not touched -------------------------------------------------------------------------------------------------

  it("an operator gets the same answer on an uncounted line as on a counted one", async () => {
    const answers: unknown[] = [];
    for (const line of [{ ...TEN, count: 10 }, TEN]) {
      const s = await seed([line]);
      const r = await refusal(save(s, { 0: { qty: 8 } }, { 0: "CAME_BACK" }, "OPERATOR"));
      answers.push({ code: r.code ?? r, reason: r.reason, rows: (await state(s)).rows });
    }
    expect(answers[1]).toEqual(answers[0]);
  }, 90_000);

  it("W-3773: switch off, the admin's cut on the invoice counts the old line, as with the switch on", async () => {
    const s = await seed([TEN], { on: false });
    await save(s, { 0: { qty: 8 } }, { 0: "CAME_BACK" });
    expect(await state(s)).toEqual({ rows: [2], shelf: [92], counts: [8], total: "40.00" });
  }, 90_000);

  it("switch off: the void and the cancel answer today's 409s word for word", async () => {
    const s = await seed([TEN], { on: false });
    expect(await refusal(voidIt(s, { 0: "CAME_BACK" }))).toMatchObject({
      status: 409,
      code: "INVOICE_VOID_SALE_NOT_A_SALE",
    });
    const cancel = as(s, () =>
      h.prisma.tenantTransaction((tx: any) =>
        assertCancelDeliveryStateUnderLock(tx, { id: s.order.id }),
      ),
    );
    expect(await refusal(cancel)).toMatchObject({
      status: 409,
      code: "ORDER_DELIVERY_QUANTITIES_MISSING",
    });
    expect(await state(s)).toEqual({ rows: [], shelf: [90], counts: [0], total: "50.00" });
  }, 90_000);

  it("a partly delivered old order is not counted from the invoice", async () => {
    const s = await seed([TEN], { status: "PARTIALLY_DELIVERED" });
    expect((await preview(s, { 0: { qty: 8 } })).shippedCuts).toEqual([]);
    expect(await refusal(voidIt(s, { 0: "CAME_BACK" }))).toMatchObject({
      status: 409,
      code: "INVOICE_VOID_SALE_NOT_A_SALE",
    });
    expect(await state(s)).toEqual({ rows: [], shelf: [90], counts: [0], total: "50.00" });
  }, 90_000);

  /** The order was delivered by a completed stop of a run that is `status`. */
  const onRoute = async (s: Seeded, status: "COMPLETED" | "IN_PROGRESS" = "COMPLETED") => {
    const { tenantId } = s;
    const { customerId } = s.order;
    const route = await h.prisma.route.create({ data: { name: "R1", tenantId } as any });
    const stop = await h.prisma.routeStop.create({
      data: { routeId: route.id, customerId, stopNumber: 1, tenantId },
    });
    const run = await h.prisma.routeRun.create({
      data: { routeId: route.id, status, scheduledDate: new Date(), tenantId },
    });
    const runStop = await h.prisma.routeRunStop.create({
      data: {
        routeRunId: run.id,
        routeStopId: stop.id,
        customerId,
        stopNumber: 1,
        status: "COMPLETED",
        tenantId,
      },
    });
    await h.prisma.order.update({
      where: { id: s.order.id },
      data: { routeRunId: run.id, routeRunStopId: runStop.id },
    });
    return runStop.id;
  };

  it.each([
    ["no count and no row", TEN, false, "COMPLETED"],
    ["no count and a driver's row of 10", TEN, true, "COMPLETED"],
    ["a count", { ...TEN, count: 10 }, false, "COMPLETED"],
    ["no count and no row, run still open", TEN, false, "IN_PROGRESS"],
    ["no count and a driver's row of 10, run still open", TEN, true, "IN_PROGRESS"],
  ] as const)(
    "a route sale, a line with %s: every cut is refused (the route's lock); a void returns all 10, or is kept only when a driver recorded it",
    async (_tag, line, driverRow, runStatus) => {
      const s = await seed([line, line]);
      const routeRunStopId = await onRoute(s, runStatus);
      if (driverRow)
        await h.prisma.deliveryMutation.createMany({
          data: s.ids.map((orderItemId, n) => ({
            tenantId: s.tenantId,
            orderId: s.order.id,
            orderItemId,
            productId: s.products[n],
            type: "DELIVERED",
            quantityDelivered: 10,
            routeRunStopId,
          })) as any,
        });
      const before = await state(s);
      const orderPage = (more: object = {}) =>
        as(s, () =>
          h.orders.updateOrderItems(
            s.order.id,
            { replaceAll: false, items: [{ id: s.ids[0], qty: 8, ...more }] },
            s.principal(),
          ),
        );
      const cut = { 0: { qty: 8 } };
      const refused: Record<string, any> = {
        kept: await refusal(save(s, cut, { 0: "KEPT" })),
        cameBack: await refusal(save(s, cut, { 0: "CAME_BACK" })),
        noAnswer: await refusal(save(s, cut)),
        order: await refusal(orderPage()),
        orderKept: await refusal(orderPage({ billOnly: true })),
        orderCameBack: await refusal(orderPage({ correctDelivered: true })),
      };
      const codes = Object.entries(refused).map(([k, v]) => [k, v.code ?? v]);
      expect(Object.fromEntries(codes)).toEqual({
        kept: "LINE_ALREADY_DELIVERED",
        cameBack: "LINE_ALREADY_DELIVERED",
        noAnswer: "LINE_ALREADY_DELIVERED",
        order: "LINE_ALREADY_DELIVERED",
        orderKept: "LINE_ALREADY_DELIVERED",
        orderCameBack: "LINE_ALREADY_DELIVERED",
      });
      expect(await state(s)).toEqual(before);
      if (!driverRow) {
        await voidIt(s, { 0: "CAME_BACK", 1: "CAME_BACK" });
        expect(await state(s)).toMatchObject({ rows: [10, 10], shelf: [100, 100] });
        return;
      }
      // master's rule (IF-1S.5, `assertCameBackRestated`): goods a driver recorded are not undone from the invoice
      expect(await refusal(voidIt(s, { 0: "CAME_BACK", 1: "KEPT" }))).toMatchObject({
        status: 409,
        code: "LINE_ALREADY_DELIVERED",
        orderItemIds: [s.ids[0]],
      });
      expect(await state(s)).toEqual(before);
      await voidIt(s, { 0: "KEPT", 1: "KEPT" });
      expect(await state(s)).toMatchObject({ rows: [], shelf: [90, 90], counts: [10, 10] });
    },
    90_000,
  );

  it("a paid old sale taken back, came back: all 10 return once at cost, the payment becomes credit, no profit is left", async () => {
    const s = await seed([{ ...TEN, cost: 3 }]);
    expect(await costs(s)).toEqual({ rows: [], revenue: 50, cogs: 30, grossProfit: 20 });
    const pay = await h.prisma.invoicePayment.create({
      data: {
        invoiceId: s.invoice.id,
        amount: 50,
        method: "CASH",
        status: "PAID",
        tenantId: s.tenantId,
      } as any,
    });
    const inv = await h.prisma.invoice.update({
      where: { id: s.invoice.id },
      data: { status: "PAID" },
    });
    await voidIt(
      s,
      { 0: "CAME_BACK" },
      { takeBack: true, expectedUpdatedAt: inv.updatedAt.toISOString() },
    );
    expect(await state(s)).toMatchObject({ rows: [10], shelf: [100], counts: [0] });
    const credit = await h.prisma.advancePayment.findMany({ where: { tenantId: s.tenantId } });
    expect(credit.map((c) => [Number(c.amount), c.sourcePaymentId])).toEqual([[50, pay.id]]);
    expect(await costs(s)).toEqual({ rows: [[10, 3]], revenue: 0, cogs: 0, grossProfit: 0 });
  }, 90_000);

  it("a partly delivered old order: a real cut save", async () => {
    const s = await seed([TEN], { status: "PARTIALLY_DELIVERED" });
    await save(s, { 0: { qty: 8 } });
    expect(await state(s)).toEqual({ rows: [2], shelf: [92], counts: [0], total: "40.00" });
  }, 90_000);

  // --- goods that left the shelf with no stock row under this order's reference --------------------------------------------

  it("a sale made before orders wrote stock rows (B562 PR-2, 2026-09-27): the shelf went down, so a came-back cut returns 2", async () => {
    const s = await seed([{ ...TEN, booked: false }]);
    await h.prisma.product.update({
      where: { id: s.products[0] },
      data: { currentStock: { decrement: 10 } },
    });
    await save(s, { 0: { qty: 8 } }, { 0: "CAME_BACK" });
    expect(await state(s)).toMatchObject({ rows: [2], shelf: [92] });
    await voidIt(s, { 0: "CAME_BACK" });
    expect(await state(s)).toMatchObject({ rows: [2, 8], shelf: [100] });
  }, 90_000);

  it("a sale merged from two orders by the real merge: a void that came back returns all 14", async () => {
    const s = await seed([TEN]);
    const { customerId } = s.order;
    for (const qty of [10, 4]) {
      const o = await h.prisma.order.create({
        data: {
          customerId,
          status: "PENDING",
          tenantId: s.tenantId,
          subtotal: qty * 5,
          total: qty * 5,
        },
      });
      await h.prisma.orderItem.create({
        data: {
          tenantId: s.tenantId,
          orderId: o.id,
          productId: s.products[0],
          qty,
          unitPrice: 5,
          subtotal: qty * 5,
        },
      });
      await h.bookSale(s.tenantId, o.id, [{ productId: s.products[0], qty }]);
    }
    await as(s, () => h.orders.mergeAllPendingForCustomer(customerId, {}));
    const order = await h.prisma.order.findFirstOrThrow({
      where: { customerId, status: "PENDING" },
      include: { lineItems: true },
    });
    expect(order.lineItems.map((l) => Number(l.qty))).toEqual([14]);
    await h.prisma.order.update({ where: { id: order.id }, data: { status: "DELIVERED" } });
    const invoice = await h.prisma.invoice.create({
      data: {
        tenantId: s.tenantId,
        customerId,
        orderId: order.id,
        invoiceNumber: `INV-W2598-${RUN}-M`,
        status: "SENT",
        subtotal: 70,
        total: 70,
        items: {
          create: [
            {
              tenantId: s.tenantId,
              orderItemId: order.lineItems[0].id,
              productId: s.products[0],
              description: "P0",
              qty: 14,
              unitPrice: 5,
              subtotal: 70,
            },
          ],
        } as any,
      },
    });
    const merged = { ...s, order, invoice, ids: [order.lineItems[0].id], baseline: s.baseline + 2 };
    await voidIt(merged, { 0: "CAME_BACK" });
    expect(await state(merged)).toMatchObject({ rows: [14], shelf: [90] });
  }, 90_000);

  it("a line the customer refused at delivery (a count of 0 on record) is not counted from the invoice", async () => {
    const s = await seed([TEN, { ...TEN, count: 10 }]);
    await h.prisma.deliveryMutation.create({
      data: {
        tenantId: s.tenantId,
        orderId: s.order.id,
        orderItemId: s.ids[0],
        productId: s.products[0],
        type: "REFUSED",
        quantityDelivered: 0,
      },
    });
    expect((await preview(s, { 0: { qty: 8 } })).shippedCuts).toEqual([]);
    expect(await refusal(save(s, { 0: { qty: 8 } }))).toMatchObject({
      status: 409,
      code: "ORDER_DELIVERY_QUANTITIES_MISSING",
    });
    expect((await state(s)).rows).toEqual([]);
  }, 90_000);
});
