/**
 * W-2968: a buyer's full list on an order with a Case line (qty in PIECES, lines named by `orderItemId`), real Postgres,
 * a REAL OrdersService over a REAL InvoicesService. Every case reads lines, order total, stock and the draft invoice.
 *
 * SAFETY: throwaway `qa-w2968-<run>-<n>` tenants approved by `assertTestTenant`; `afterAll` deletes exactly those.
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
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { describeDb } from "../common/testing/db-spec";
import { buildGlobalValidationPipe } from "../common/global-validation-pipe";
import { buildInvoiceLedHarness } from "../invoices/correction/testing/invoice-led-db-harness";
import { toCustomerOrder } from "../common/staff-only-fields";
import { addChangedUnitPrices } from "./buyer-unit-price";
import { UpdateOrderItemsDto } from "./dto/update-order-items.dto";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let seq = 0;

describeDb("W-2968: buyer full-list edit of an order with a Case line, real Postgres", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  const tenants: string[] = [];

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
  }, 120_000);

  afterAll(async () => {
    for (const tenantId of tenants) {
      const w = { where: { tenantId } };
      for (const table of [
        "customerPrice",
        "auditLog",
        "stockMovement",
        "invoiceItem",
        "invoice",
        "orderRevision",
        "orderItem",
        "order",
        "customer",
        "productUnit",
        "product",
        "user",
      ] as const) {
        // eslint-disable-next-line no-await-in-loop
        await (h.prisma[table] as any).deleteMany(w).catch(() => undefined);
      }
      // eslint-disable-next-line no-await-in-loop
      await h.prisma.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
    }
    await h?.prisma.$disconnect();
  }, 120_000);

  /** A PENDING order: 3 Cases of 12 (+ `loose` pieces) at `price`, plus 4 of a plain $5 item; 500 of each in stock. */
  async function seed(
    opts: { draft?: boolean; loose?: number; price?: number; type?: string } = {},
  ) {
    const { prisma } = h;
    const slug = assertTestTenant(`qa-w2968-${RUN}-${++seq}`, "buyer-unit-replace.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: slug } })).id;
    tenants.push(tenantId);
    const user = await prisma.user.create({
      data: {
        email: `c-${slug}@example.invalid`,
        username: `c-${slug}`,
        role: "CUSTOMER",
        tenantId,
      },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: "Acme Retail", contactName: "Tester", tenantId },
    });
    const cola = await prisma.product.create({
      data: {
        name: `Cola ${slug}`,
        unit: "Box",
        pricePerUnit: 55,
        unitsPerBox: 6,
        currentStock: 500,
        tenantId,
      },
    });
    await prisma.productUnit.create({
      data: { tenantId, productId: cola.id, label: "Case", factorToBase: 12, price: "100.00" },
    });
    const tray = await prisma.product.create({
      data: { name: `Tray ${slug}`, unit: "ea", pricePerUnit: 5, currentStock: 500, tenantId },
    });
    const loose = opts.loose ?? 0;
    const price = opts.price ?? 100;
    const pieces = 36 + loose;
    const amount = Math.round((price * pieces * 100) / 12) / 100;
    const caseData = {
      productId: cola.id,
      unitLabel: "Case",
      unitsPerBox: 12,
      qty: pieces,
      boxes: 3,
      pieces: loose,
      unitPrice: price,
      subtotal: amount,
    };
    const plainData = { productId: tray.id, qty: 4, unitPrice: 5, subtotal: 20 };
    const sum = { subtotal: amount + 20, total: amount + 20 };
    const order = await prisma.order.create({
      data: { customerId: customer.id, status: "PENDING", tenantId, ...sum },
    });
    const orderId = order.id;
    const caseLine = await prisma.orderItem.create({
      data: {
        tenantId,
        orderId,
        position: 0,
        notes: "leave at the back door",
        priceType: (opts.type ?? "STANDARD") as any,
        ...caseData,
      },
    });
    const plain = await prisma.orderItem.create({
      data: { tenantId, orderId, position: 1, ...plainData },
    });
    await h.bookSale(tenantId, orderId, [
      { productId: cola.id, qty: pieces },
      { productId: tray.id, qty: 4 },
    ]);
    if (opts.draft) {
      await prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderId,
          invoiceNumber: `INV-W2968-${RUN}-${seq}`,
          status: "DRAFT",
          ...sum,
          items: {
            create: [
              { tenantId, orderItemId: caseLine.id, description: cola.name, ...caseData },
              { tenantId, orderItemId: plain.id, description: tray.name, ...plainData },
            ],
          } as any,
        },
      });
    }
    const buyer = {
      sub: user.id,
      username: user.username,
      role: "CUSTOMER",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    } as JwtPayload;
    const keep = { productId: cola.id, orderItemId: caseLine.id };
    const other = { productId: tray.id, orderItemId: plain.id, qty: 4 };
    return {
      tenantId,
      orderId,
      caseLine,
      plain,
      cola,
      tray,
      buyer,
      keep,
      other,
      customerId: customer.id,
    };
  }
  type Seeded = Awaited<ReturnType<typeof seed>>;

  // the page's own request, through the app's validation pipe (main.ts)
  const pipe = buildGlobalValidationPipe();
  const save = async (s: Seeded, items: unknown[], extra: Record<string, unknown> = {}) => {
    const dto = await pipe.transform(
      { items, namesLines: true, ...extra },
      { type: "body", metatype: UpdateOrderItemsDto },
    );
    return h.tenantCtx.run(s.tenantId, () =>
      h.orders.updateOrderItems(s.orderId, dto, s.buyer, { buyerLineIds: true }),
    );
  };

  async function read(s: Seeded) {
    const { prisma } = h;
    const lines = await prisma.orderItem.findMany({
      where: { orderId: s.orderId },
      orderBy: { position: "asc" },
    });
    const invoice = await prisma.invoice.findFirst({
      where: { orderId: s.orderId },
      include: { items: true },
    });
    const stock = await prisma.product.findUniqueOrThrow({ where: { id: s.cola.id } });
    const cases = lines.find((l) => l.unitLabel === "Case");
    const billed = invoice?.items.find((i) => i.productId === s.cola.id && i.unitLabel === "Case");
    return {
      lines,
      cases: cases && {
        id: cases.id,
        position: cases.position,
        notes: cases.notes,
        qty: Number(cases.qty),
        boxes: cases.boxes,
        pieces: cases.pieces,
        price: Number(cases.unitPrice),
        subtotal: Number(cases.subtotal),
      },
      total: Number((await prisma.order.findUniqueOrThrow({ where: { id: s.orderId } })).total),
      stock: Number(stock.currentStock),
      billed: billed ? Number(billed.qty) : 0,
      invoiceTotal: invoice ? Number(invoice.total) : null,
    };
  }

  describe.each([
    ["waiting for approval", false],
    ["with an open draft invoice", true],
  ] as const)("an order %s", (_name, draft) => {
    const money = (total: number) => ({ total, invoiceTotal: draft ? total : null });

    it("nothing changed: the Case row is the same row, to the cent", async () => {
      const s = await seed({ draft, loose: 8 });
      const before = await read(s);
      await save(s, [{ ...s.keep, qty: 44 }, s.other]);
      const after = await read(s);
      expect(after.cases).toEqual(before.cases);
      expect(after).toMatchObject({ stock: before.stock, ...money(386.67) });
    }, 60_000);

    it("only the plain line changes: the Case row keeps its id, price, pieces and place", async () => {
      const s = await seed({ draft, loose: 8 });
      const before = await read(s);
      await save(s, [
        { ...s.keep, qty: 44 },
        { ...s.other, qty: 6 },
      ]);
      const after = await read(s);
      expect(after.cases).toEqual(before.cases);
      expect(after).toMatchObject({ stock: before.stock, ...money(396.67) });
    }, 60_000);

    it.each([
      ["3 + 8 -> 4 Cases + 8", 56, 4, 466.67, -12],
      ["3 + 8 -> 2 Cases + 8", 32, 2, 266.67, 12],
    ] as const)(
      "%s: pieces, price, stock and invoice agree",
      async (_t, qty, boxes, amount, delta) => {
        const s = await seed({ draft, loose: 8 });
        const before = await read(s);
        await save(s, [{ ...s.keep, qty }, s.other]);
        const after = await read(s);
        expect(after.cases).toEqual({
          ...before.cases,
          qty,
          boxes,
          pieces: 8,
          price: 100,
          subtotal: amount,
        });
        expect(after.stock).toBe(before.stock + delta);
        expect(after).toMatchObject({
          billed: draft ? qty : 0,
          ...money(Math.round((amount + 20) * 100) / 100),
        });
      },
      60_000,
    );

    it("adds packs of the same product as a plain line and leaves the Case line", async () => {
      const s = await seed({ draft });
      await save(s, [{ ...s.keep, qty: 36 }, s.other, { productId: s.tray.id, qty: 1 }]);
      const after = await read(s);
      expect(after.cases).toMatchObject({ id: s.caseLine.id, qty: 36, subtotal: 300 });
      expect(after.lines).toHaveLength(3);
      expect(after).toMatchObject(money(325));
    }, 60_000);

    it("removes the plain line and keeps the Case line", async () => {
      const s = await seed({ draft });
      await save(s, [{ ...s.keep, qty: 36 }]);
      const after = await read(s);
      expect(after.lines.map((l) => l.id)).toEqual([s.caseLine.id]);
      expect(after).toMatchObject(money(300));
    }, 60_000);

    it("removes the Case line: its pieces go back to stock", async () => {
      const s = await seed({ draft, loose: 8 });
      const before = await read(s);
      await save(s, [s.other]);
      const after = await read(s);
      expect(after.cases).toBeUndefined();
      expect(after).toMatchObject({ stock: before.stock + 44, billed: 0, ...money(20) });
    }, 60_000);
  });

  it("a Case sold at $90, today $100: unchanged stays, a new count prices the whole line today", async () => {
    const s = await seed({ price: 90 });
    await save(s, [{ ...s.keep, qty: 36 }, s.other]);
    expect((await read(s)).cases).toMatchObject({ price: 90, subtotal: 270 });
    // the plain line was re-created by the first save: name its new row, as a reloaded page does
    const plain = { ...s.other, orderItemId: (await read(s)).lines[1].id };
    await save(s, [{ ...s.keep, qty: 48 }, plain]);
    expect((await read(s)).cases).toMatchObject({ price: 100, subtotal: 400 });
  }, 60_000);

  it("a price the office typed stays on a new count", async () => {
    const s = await seed({ price: 90, type: "MANUAL" });
    await save(s, [{ ...s.keep, qty: 48 }, s.other]);
    expect((await read(s)).cases).toMatchObject({ price: 90, subtotal: 360 });
  }, 60_000);

  it.each([
    ["40 pieces on a Case of 12", 40, true, true],
    ["a Case entry with no line id", 36, false, true],
    ["a list that names no lines", 36, true, false],
  ] as const)(
    "%s is today's 409 and writes nothing",
    async (_t, qty, withId, namesLines) => {
      const s = await seed({ draft: true });
      const before = await read(s);
      const entry = withId ? { ...s.keep, qty } : { productId: s.cola.id, qty };
      await expect(save(s, [entry, s.other], { namesLines })).rejects.toMatchObject({
        response: { code: "UNIT_AWARE_LINE" },
      });
      expect(await read(s)).toEqual(before);
    },
    60_000,
  );

  it("an office change made meanwhile is not overwritten", async () => {
    const s = await seed();
    const before = await read(s);
    await expect(
      save(s, [{ ...s.keep, qty: 48 }, s.other], { expectedRevisionNumber: 99 }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await read(s)).toEqual(before);
  }, 60_000);

  // W-2968 race: the office writes after the buyer's save has read the order and before it takes the lock.
  async function inTheGap(s: Seeded, run: () => Promise<unknown>) {
    const tax = h.orders.getTaxRate.bind(h.orders);
    const spy = jest.spyOn(h.orders as any, "getTaxRate").mockImplementationOnce(async () => {
      await run();
      return tax();
    });
    return { done: () => spy.mockRestore() };
  }
  const office = async (s: Seeded, items: unknown[]) => {
    const tag = `o-${randomUUID().slice(0, 8)}`;
    const user = await h.prisma.user.create({
      data: {
        email: `${tag}@example.invalid`,
        username: tag,
        role: "TENANT_ADMIN",
        tenantId: s.tenantId,
      },
    });
    const actor = { ...s.buyer, sub: user.id, username: tag, role: "TENANT_ADMIN" } as JwtPayload;
    return h.orders.updateOrderItems(s.orderId, { items, replaceAll: false } as never, actor);
  };
  /** A plain-only order (its Case row removed by hand, so master's source can run these cases too). */
  async function plainOrder() {
    const s = await seed();
    await h.prisma.orderItem.delete({ where: { id: s.caseLine.id } });
    return s;
  }
  const addCase = (s: Seeded) => ({
    productId: s.cola.id,
    unitLabel: "Case",
    qty: 1,
    action: "ADD",
  });
  const revisions = (s: Seeded) =>
    h.prisma.orderRevision.count({ where: { orderId: s.orderId, tenantId: s.tenantId } });

  it.each([
    ["names its lines", true],
    ["names no lines", false],
  ] as const)(
    "a Case line added in the gap survives a list that %s",
    async (_t, namesLines) => {
      const s = await plainOrder();
      const stock = (await read(s)).stock;
      const before = await revisions(s);
      const mine = namesLines ? s.other : { productId: s.tray.id, qty: 4 };
      const gap = await inTheGap(s, () => office(s, [addCase(s)]));
      await save(s, [{ ...mine, qty: 6 }], { namesLines });
      gap.done();
      const after = await read(s);
      expect(after.cases).toMatchObject({ qty: 12, price: 100, subtotal: 100 });
      expect(after).toMatchObject({ total: 130, stock: stock - 12 });
      expect(after.lines.map((l) => [l.position, Number(l.qty)]).length).toBe(2);
      expect(new Set(after.lines.map((l) => l.position)).size).toBe(2);
      expect(await revisions(s)).toBe(before + 2); // the office's one and the buyer's one
    },
    60_000,
  );

  it("the office changes the buyer's line in the same gap: the buyer's count wins, as on master", async () => {
    const s = await plainOrder();
    const gap = await inTheGap(s, async () => {
      await office(s, [{ id: s.other.orderItemId, qty: 9 }]);
      await office(s, [addCase(s)]);
    });
    await save(s, [{ ...s.other, qty: 6 }]);
    gap.done();
    const after = await read(s);
    const plain = after.lines.find((l) => l.productId === s.tray.id)!;
    expect(Number(plain.qty)).toBe(6);
    expect(after.cases).toMatchObject({ qty: 12, subtotal: 100 });
  }, 60_000);

  it("with a revision number the same race keeps master's stale answer and writes nothing", async () => {
    const s = await plainOrder();
    const expectedRevisionNumber = await h.prisma.orderRevision
      .aggregate({
        where: { orderId: s.orderId, tenantId: s.tenantId },
        _max: { revisionNumber: true },
      })
      .then((r) => r._max.revisionNumber ?? 0);
    let officeSaw: Awaited<ReturnType<typeof read>> | undefined;
    const gap = await inTheGap(s, async () => {
      await office(s, [addCase(s)]);
      officeSaw = await read(s);
    });
    await expect(
      save(s, [{ ...s.other, qty: 6 }], { expectedRevisionNumber }),
    ).rejects.toMatchObject({ response: { code: "ORDER_REVISION_STALE" } });
    gap.done();
    expect(await read(s)).toEqual(officeSaw);
  }, 60_000);

  it("another business's line id never touches that line", async () => {
    const mine = await seed();
    const theirs = await seed();
    const before = await read(theirs);
    const foreign = { productId: mine.tray.id, orderItemId: theirs.caseLine.id, qty: 1 };
    await save(mine, [{ ...mine.keep, qty: 36 }, mine.other, foreign]).catch(() => undefined);
    expect(await read(theirs)).toEqual(before);
  }, 60_000);

  /** The buyer's own order detail, as `getOrder` answers it. */
  const detail = (s: Seeded) =>
    h.tenantCtx.run(s.tenantId, async () => {
      const found = await h.orders.findOne(s.orderId, s.buyer);
      const order = await addChangedUnitPrices(h.orders, s.customerId, toCustomerOrder(found));
      return (order as any).lineItems.find((l: any) => l.unitLabel === "Case");
    });

  it.each([
    ["a list price that moved", { price: 90 }, {}, 100],
    ["a tier price", {}, { priceTier3: "80.00" }, 80],
    ["a customer price (their own tier)", {}, { priceTier3: "85.00" }, 85],
    ["a price the office typed", { price: 90, type: "MANUAL" }, {}, 90],
  ] as const)(
    "shown before Save = saved: %s",
    async (what, opts, ladder, shown) => {
      const s = await seed(opts);
      await h.prisma.productUnit.updateMany({ where: { tenantId: s.tenantId }, data: ladder });
      if (what.startsWith("a tier"))
        await h.prisma.customer.update({ where: { id: s.customerId }, data: { pricingTier: 3 } });
      if (what.startsWith("a customer"))
        await h.prisma.customerPrice.create({
          data: {
            tenantId: s.tenantId,
            customerId: s.customerId,
            productId: s.cola.id,
            pricingTier: 3,
          },
        });
      const before = await read(s);
      expect((await detail(s)).changedUnitPrice).toBe(shown);
      expect(await read(s)).toEqual(before); // loading writes nothing
      await save(s, [{ ...s.keep, qty: 48 }, s.other]);
      expect((await read(s)).cases).toMatchObject({ price: shown, subtotal: shown * 4 });
    },
    60_000,
  );

  it("shown before Save = saved: a Case line under a product promotion (neither applies it)", async () => {
    const s = await seed();
    const promo = h.orders.promotionsService;
    h.orders.promotionsService = {
      activeForCatalog: async () => [
        {
          id: "p",
          type: "PERCENT",
          value: 10,
          isActive: true,
          scope: "PRODUCTS",
          productIds: [s.cola.id, s.tray.id],
        },
      ],
    };
    try {
      expect((await detail(s)).changedUnitPrice).toBe(100);
      await save(s, [{ ...s.keep, qty: 48 }, s.other]);
    } finally {
      h.orders.promotionsService = promo;
    }
    const after = await read(s);
    expect(after.cases).toMatchObject({ price: 100, subtotal: 400 });
    expect(Number(after.lines[1].unitPrice)).toBe(4.5); // the promotion is live: the plain line got it
  }, 60_000);

  it("shown before Save = saved: a price that rounds, with loose pieces", async () => {
    const s = await seed({ loose: 8 });
    await h.prisma.customer.update({ where: { id: s.customerId }, data: { pricingTier: 3 } });
    await h.prisma.productUnit.updateMany({
      where: { tenantId: s.tenantId },
      data: { priceTier3: "33.33" },
    });
    const shown = (await detail(s)).changedUnitPrice;
    expect(shown).toBe(33.33);
    await save(s, [{ ...s.keep, qty: 56 }, s.other]);
    // 33.33 x (4 + 8/12) = 155.54: the page's formula (computeLineSubtotal) on the shown price
    expect((await read(s)).cases).toMatchObject({ price: shown, subtotal: 155.54 });
  }, 60_000);

  it("a line that carries no price gets no changed price either", async () => {
    const s = await seed();
    const line = await h.tenantCtx.run(s.tenantId, async () => {
      const order: any = toCustomerOrder(await h.orders.findOne(s.orderId, s.buyer));
      for (const l of order.lineItems) delete l.unitPrice;
      await addChangedUnitPrices(h.orders, s.customerId, order);
      return order.lineItems.find((l: any) => l.unitLabel === "Case");
    });
    expect(line).not.toHaveProperty("changedUnitPrice");
  }, 60_000);

  it("the answer adds that one number and nothing else about the price", async () => {
    const s = await seed({ price: 90 });
    const plainDetail = await h.tenantCtx.run(s.tenantId, async () =>
      (toCustomerOrder(await h.orders.findOne(s.orderId, s.buyer)) as any).lineItems.find(
        (l: any) => l.unitLabel === "Case",
      ),
    );
    const { changedUnitPrice, ...rest } = await detail(s);
    expect(changedUnitPrice).toBe(100);
    expect(rest).toEqual(plainDetail);
  }, 60_000);
});
