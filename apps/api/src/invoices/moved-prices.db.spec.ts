/**
 * W-3621, real Postgres: an invoice moves from acme-a to acme-b. The move writes every line's price down, the read says
 * each line's price for the new customer, a save of that price keeps it, and the earlier one can be put back to the cent.
 * Cola 5 x 20.00, Gum 2 boxes and 6 of 12 at 24.00, Water 3 Cases at 120.00: 520.00; for acme-b 18.00, 22.80, 114.00: 489.00.
 * Collected only by jest.db.config.js. Throwaway `qa-w3621-<run>-<n>` tenants (`assertTestTenant`), acme data.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import type { MovedPrice } from "@routeflow/types";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { describeDb } from "../common/testing/db-spec";
import { warmLockPool } from "../common/testing/warm-lock-pool";
import {
  buildInvoiceLedHarness,
  deleteTestTenants,
} from "./correction/testing/invoice-led-db-harness";
import { INVOICE_EDIT_BEFORE_DELIVERY_KEY } from "./invoice-led";
import { InvoiceCustomerMove } from "./invoice-customer-move";
import { recorderOf } from "./payment-row-writer";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const ROADS = [
  "draft, no order",
  "sent, no order",
  "draft of an open order",
  "sent sale",
  "paid sale",
] as const;
type Road = (typeof ROADS)[number];

describeDb("W-3621: prices after the customer changes, real Postgres", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  let mover: InvoiceCustomerMove;
  const tenants: string[] = [];
  const typedPrices = new Set<string>();

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    Object.assign(h.invoicesService, {
      entitlements: {
        hasFlag: async () => true,
        hasFlagStrict: async (t: string) => typedPrices.has(t),
      },
    });
    mover = new InvoiceCustomerMove(
      h.prisma,
      { syncInvoiceCommissionSafe: async () => undefined } as never,
      { assertLinesSellable: async () => undefined } as never,
      { can: async () => false } as never,
      { assertAuthorizedOrThrow: async () => undefined } as never,
    );
    await warmLockPool("order-merge", 2);
  }, 120_000);

  afterAll(async () => {
    for (const tenantId of tenants) {
      await h.prisma.customerUnitPrice.deleteMany({ where: { tenantId } });
      await h.prisma.customerPrice.deleteMany({ where: { tenantId } });
    }
    await deleteTestTenants(h.prisma, tenants);
    await h.prisma.$disconnect();
  }, 120_000);

  async function business() {
    const prisma: any = h.prisma;
    const slug = assertTestTenant(
      `qa-w3621-${RUN}-${tenants.length + 1}`,
      "moved-prices.db.spec.ts",
    );
    const tenantId: string = (await prisma.tenant.create({ data: { slug, name: slug } })).id;
    tenants.push(tenantId);
    h.switchOn.add(tenantId);
    await prisma.tenantFeatureConfig.create({
      data: { tenantId, featureKey: INVOICE_EDIT_BEFORE_DELIVERY_KEY, mode: "on", reason: "test" },
    });
    const mkUser = async (tag: string, role: string, deniedPermissionGroups: string[] = []) =>
      (
        await prisma.user.create({
          data: {
            email: `${tag}-${slug}@example.invalid`,
            username: `${tag}-${slug}`,
            role,
            tenantId,
            deniedPermissionGroups,
          },
        })
      ).id;
    const mkCustomer = async (tag: string, pricingTier: number) =>
      (
        await prisma.customer.create({
          data: {
            userId: await mkUser(tag, "CUSTOMER"),
            businessName: `acme-${tag}`,
            contactName: "Tester",
            pricingTier,
            tenantId,
          },
        })
      ).id as string;
    const user = {
      sub: await mkUser("admin", "TENANT_ADMIN"),
      username: "admin",
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    } as JwtPayload;
    const clerk = {
      ...user,
      sub: await mkUser("clerk", "OPERATOR", ["PRICING"]),
      role: "OPERATOR",
    } as JwtPayload;
    const [a, b, c] = [
      await mkCustomer("a", 2),
      await mkCustomer("b", 3),
      await mkCustomer("c", 4),
    ];
    const mkProduct = (name: string, prices: object, more = {}) =>
      prisma.product.create({
        data: {
          name: `${name} ${slug}`,
          unit: "ea",
          currentStock: 1000,
          tenantId,
          ...prices,
          ...more,
        },
      });
    // Cola's 20.00 is typed for acme-a (their own price is 21.00), with a reason.
    const cola = await mkProduct("Cola", {
      pricePerUnit: 25,
      priceTier2: 21,
      priceTier3: 18,
      priceTier4: 17,
    });
    const gum = await mkProduct(
      "Gum",
      { pricePerUnit: 25, priceTier2: 24, priceTier3: 22.8, priceTier4: 22 },
      { unit: "Box", unitsPerBox: 12 },
    );
    const water = await mkProduct("Water", {
      pricePerUnit: 6,
      priceTier2: 5.5,
      priceTier3: 5,
      priceTier4: 4,
    });
    await prisma.productUnit.create({
      data: {
        tenantId,
        productId: water.id,
        label: "Case",
        factorToBase: 24,
        price: 125,
        priceTier2: 120,
        priceTier3: 114,
        priceTier4: 110,
      },
    });
    const run = <T>(fn: () => Promise<T>) => h.tenantCtx.run(tenantId, fn);

    const LINES = [
      {
        productId: cola.id,
        description: "Cola",
        qty: 5,
        unitPrice: 20,
        subtotal: 100,
        priceType: "DISCOUNTED",
        originalPrice: 25,
        overrideReason: "deal for a",
      },
      {
        productId: gum.id,
        description: "Gum",
        qty: 30,
        boxes: 2,
        pieces: 6,
        unitsPerBox: 12,
        unitPrice: 24,
        subtotal: 60,
        priceType: "SPECIAL",
      },
      {
        productId: water.id,
        description: "Water",
        qty: 72,
        boxes: 3,
        pieces: 0,
        unitsPerBox: 24,
        unitLabel: "Case",
        unitPrice: 120,
        subtotal: 360,
        priceType: "SPECIAL",
      },
    ];
    let n = 0;
    /** An invoice without an order, as stored. */
    const plain = async (lines: object[] = LINES, more: Record<string, unknown> = {}) => {
      const total = lines.reduce((t, l: any) => t + l.subtotal + (l.categoryTaxAmount ?? 0), 0);
      const inv = await prisma.invoice.create({
        data: {
          tenantId,
          customerId: a,
          invoiceNumber: `INV-W3621-${RUN}-${tenants.length}-${(n += 1)}`,
          status: "DRAFT",
          subtotal: lines.reduce((t, l: any) => t + l.subtotal, 0),
          total,
          ...more,
          items: {
            create: lines.map((l, position) => ({ description: "x", tenantId, position, ...l })),
          },
        },
      });
      return inv.id as string;
    };
    /** A sale by the real door, its Cola price typed with a reason. */
    const sell = async (
      deliveredNow: boolean,
      items: object[] = [
        { productId: cola.id, qty: 5, unitPrice: 20, overrideReason: "deal for a" },
        { productId: gum.id, qty: 30, boxes: 2, pieces: 6 },
        { productId: water.id, qty: 3, unitLabel: "Case" },
      ],
    ) => {
      const sale: any = await run(() =>
        h.orders.createSale({ customerId: a, items, deliveredNow } as never, user, {
          idempotencyKey: `w3621-${randomUUID()}`,
        }),
      );
      return (await prisma.invoice.findFirstOrThrow({ where: { orderId: sale.orderId } }))
        .id as string;
    };
    const pay = (id: string, amount: number) =>
      run(() =>
        h.invoicesService.recordPayment(id, { amount, method: "CASH" } as never, {
          by: recorderOf(user, "STAFF"),
        }),
      );
    const make = async (road: Road): Promise<string> => {
      if (road === "draft, no order") return plain();
      if (road === "sent, no order") return plain(LINES.slice(0, 2), { status: "SENT" });
      const id = await sell(road !== "draft of an open order");
      if (road === "paid sale") await pay(id, 520);
      return id;
    };
    const read = (id: string, who = user): Promise<any> =>
      run(() => h.invoicesService.findOne(id, who));
    /** A sent invoice comes back as a draft (one step), so it is sent again, as a person does. */
    const move = async (id: string, customerId: string, sendAgain = true) => {
      const inv = await prisma.invoice.findUniqueOrThrow({ where: { id } });
      await run(() =>
        mover.move(
          id,
          {
            customerId,
            expectedUpdatedAt: inv.updatedAt.toISOString(),
            reason: "wrong customer",
            ...(inv.status === "PAID" ? { paidBy: "NEW_CUSTOMER" } : {}),
          } as never,
          user,
        ),
      );
      if (inv.status === "SENT" && sendAgain) await run(() => h.invoicesService.send(id));
    };
    /** The edit page's save: every line back as read, with the change. Its answer is the invoice as read after it. */
    const save = async (
      id: string,
      change: (l: any, p: MovedPrice | undefined) => object,
      who = user,
    ) => {
      const inv = await read(id, who);
      return run(() =>
        h.invoicesService.update(
          id,
          {
            expectedUpdatedAt: new Date(inv.updatedAt).toISOString(),
            expectedOrderRevisionNumber: inv.orderRevisionNumber,
            items: inv.items.map((l: any) => ({
              id: l.id,
              productId: l.productId,
              description: l.description,
              ...(l.unitLabel
                ? { unitLabel: l.unitLabel, qty: l.boxes ?? Number(l.qty) }
                : { qty: Number(l.qty), boxes: l.boxes, pieces: l.pieces }),
              unitPrice: Number(l.unitPrice),
              discount: Number(l.discount),
              taxRate: Number(l.taxRate),
              promoFreeUnits: l.promoFreeUnits ?? undefined,
              ...change(
                l,
                inv.movedPrices?.find((p: MovedPrice) => p.id === l.id),
              ),
            })),
          } as never,
          who,
        ),
      );
    };
    const useAll = (id: string, who = user) =>
      save(id, (_l, p) => (p?.price != null && !p.left ? { unitPrice: p.price } : {}), who);
    const undoAll = (id: string) =>
      save(id, (_l, p) =>
        p?.was != null && !p.left
          ? { unitPrice: p.was, overrideReason: p.reason ?? undefined }
          : {},
      );
    /** What the invoice bills, and its order where it has one. */
    const book = async (id: string) => {
      const inv = await prisma.invoice.findUniqueOrThrow({
        where: { id },
        include: { items: true, order: { include: { lineItems: true } } },
      });
      const of = (p: { id: string }) => inv.items.find((l: any) => l.productId === p.id);
      const billed = [cola, gum, water].flatMap((p) => of(p) ?? []);
      return {
        total: Number(inv.total),
        order: inv.order && Number(inv.order.total),
        orderLines:
          inv.order &&
          inv.order.lineItems
            .filter((l: any) => l.status !== "CANCELLED")
            .reduce((t: number, l: any) => t + Number(l.subtotal), 0),
        prices: billed.map((l) => Number(l.unitPrice)),
        types: billed.map((l) => l.priceType),
        reason: of(cola)?.overrideReason ?? null,
      };
    };
    /** `movedPrices` in the order Cola, Gum, Water, without the ids. */
    const shown = async (id: string, who = user) => {
      const inv = await read(id, who);
      const lineOf = (p: { id: string }) => inv.items.find((l: any) => l.productId === p.id);
      return [cola, gum, water].filter(lineOf).map((p) => {
        const line = lineOf(p);
        const { id: _id, ...rest } =
          inv.movedPrices?.find((m: MovedPrice) => m.id === line.id) ?? {};
        return rest;
      });
    };
    const lastMove = async (id: string) =>
      (
        await prisma.auditLog.findFirst({
          where: { tenantId, entityId: id, action: "invoice.customer-changed" },
          orderBy: { createdAt: "desc" },
        })
      ).meta;
    return {
      tenantId,
      user,
      clerk,
      a,
      b,
      c,
      cola,
      gum,
      water,
      prisma,
      run,
      plain,
      sell,
      pay,
      make,
      read,
      move,
      save,
      useAll,
      undoAll,
      book,
      shown,
      lastMove,
    };
  }

  const MOVED = [
    { was: 20, reason: "deal for a", price: 18 },
    { was: 24, reason: null, price: 22.8 },
    { was: 120, reason: null, price: 114 },
  ];

  describe.each(ROADS)("%s", (road) => {
    const linked = !road.endsWith("no order");
    // An issued invoice without an order takes no edit that names a unit (400, as on master), so it has no Case here.
    const cut = road === "sent, no order" ? 2 : 3;
    const [first, after] = cut === 2 ? [160, 147] : [520, 489];

    it("T1-T3: the move writes the prices down; the offered ones are kept as this customer's own; Undo gives the first total back", async () => {
      const s = await business();
      const id = await s.make(road);
      expect(await s.book(id)).toMatchObject({ total: first, reason: "deal for a" });
      expect((await s.read(id)).movedPrices).toBeUndefined();

      await s.move(id, s.b);
      expect(await s.shown(id)).toEqual(MOVED.slice(0, cut));
      const { extra } = await s.lastMove(id);
      expect(JSON.parse(extra.lines)).toHaveLength(cut);
      expect(extra.paidBy).toBe(road === "paid sale" ? "NEW_CUSTOMER" : undefined);

      const saved: any = await s.useAll(id);
      expect(await s.book(id)).toEqual({
        total: after,
        order: linked ? after : null,
        orderLines: linked ? after : null,
        prices: [18, 22.8, 114].slice(0, cut),
        types: Array(cut).fill("SPECIAL"),
        reason: null,
      });
      if (road === "paid sale")
        expect(saved.invoicesRestated).toEqual([expect.objectContaining({ creditCreated: 31 })]);
      expect(await s.shown(id)).toEqual(MOVED.slice(0, cut)); // the next day: Undo has what it needs, whatever the save did to the lines

      await s.undoAll(id);
      expect(await s.book(id)).toMatchObject({
        total: first,
        order: linked ? first : null,
        orderLines: linked ? first : null,
        prices: [20, 24, 120].slice(0, cut),
        reason: "deal for a",
      });
    }, 60_000);
  });

  it("T1: 2,100 lines move, and the row that records it keeps them as one text", async () => {
    const s = await business();
    const line = { productId: s.cola.id, qty: 1, unitPrice: 20, subtotal: 20 };
    const id = await s.plain(Array.from({ length: 2100 }, () => line));
    await s.move(id, s.b);
    const { movedPrices } = await s.read(id);
    expect(movedPrices).toHaveLength(2100);
    expect(movedPrices[2099]).toMatchObject({ was: 20, price: 18 });
  }, 120_000);

  it("T1: an exact Undo of the move keeps `undoOf` beside the lines", async () => {
    const s = await business();
    const id = await s.make("sent sale");
    await s.move(id, s.b);
    await s.move(id, s.a);
    const { extra } = await s.lastMove(id);
    expect(extra).toEqual({
      lines: expect.any(String),
      sale: expect.any(String), // W-3910: an order's invoice also records which invoices moved with it
      ...(extra.undoOf && { undoOf: expect.any(String) }),
    });
  }, 60_000);

  it("T2: a price typed for this customer on the product wins over their level, and the save keeps it", async () => {
    const s = await business();
    typedPrices.add(s.tenantId);
    await s.prisma.customerUnitPrice.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.b,
        productId: s.cola.id,
        unitRef: "pack",
        price: 17.5,
      },
    });
    const id = await s.make("draft, no order");
    await s.move(id, s.b);
    expect((await s.shown(id))[0]).toMatchObject({ was: 20, price: 17.5 });
    await s.useAll(id);
    expect(await s.book(id)).toMatchObject({
      total: 486.5,
      types: ["SPECIAL", "SPECIAL", "SPECIAL"],
    });
  }, 60_000);

  it("T2-T3: a delivered sale's draft after the move, before it is sent again: 147.00, then 160.00 back", async () => {
    const s = await business();
    const id = await s.sell(true, [
      { productId: s.cola.id, qty: 5, unitPrice: 20, overrideReason: "deal for a" },
      { productId: s.gum.id, qty: 30, boxes: 2, pieces: 6 },
    ]);
    await s.move(id, s.b, false);
    await s.useAll(id);
    expect(await s.book(id)).toMatchObject({ total: 147, order: 147 });
    await s.undoAll(id);
    expect(await s.book(id)).toMatchObject({ total: 160, order: 160, reason: "deal for a" });
  }, 60_000);

  it("T3: a line discount on an invoice without an order: 190.00, 170.00, 190.00", async () => {
    const s = await business();
    const line = { productId: s.cola.id, qty: 10, unitPrice: 20, discount: 10, subtotal: 190 };
    const id = await s.plain([line]);
    await s.move(id, s.b);
    await s.useAll(id);
    expect((await s.book(id)).total).toBe(170);
    await s.undoAll(id);
    expect((await s.book(id)).total).toBe(190);
  }, 60_000);

  it("T3: Undo after a save brings the kind of price back too: Special, not Discounted", async () => {
    const s = await business();
    const line = { productId: s.cola.id, qty: 5, unitPrice: 17, subtotal: 85 };
    const id = await s.plain([{ ...line, priceType: "SPECIAL", originalPrice: 20 }]);
    await s.move(id, s.b);
    await s.useAll(id);
    await s.undoAll(id);
    expect(await s.book(id)).toMatchObject({ total: 85, types: ["SPECIAL"] });
  }, 60_000);

  it("T9: the list and a buyer's read never carry the lines the move wrote down", async () => {
    const s = await business();
    const id = await s.make("sent sale");
    await s.move(id, s.b);
    const list = await s.run(() => h.invoicesService.findAll({} as never, s.user));
    const buyers = await s.run(() => h.invoicesService.findOne(id));
    expect(list.data).toHaveLength(1);
    for (const out of [list, buyers])
      expect(JSON.stringify(out)).not.toMatch(/movedPrices|unitPrice\\"/);
  }, 60_000);

  describe("T4: back at a former customer", () => {
    it("a, b, a untouched: nothing to offer", async () => {
      const s = await business();
      const id = await s.make("draft, no order");
      await s.move(id, s.b);
      await s.move(id, s.a);
      expect(await s.shown(id)).toEqual(MOVED.map(({ price: _p, ...rest }) => rest));
    }, 60_000);

    it.each(["draft, no order", "sent sale"] as const)(
      "%s: a, b saved at 18.00, a: the price it had there, marked `back`",
      async (road) => {
        const s = await business();
        const id = await s.make(road);
        await s.move(id, s.b);
        await s.useAll(id);
        await s.move(id, s.a);
        expect((await s.shown(id))[0]).toEqual({ was: 18, reason: null, price: 20, back: true });
        await s.useAll(id);
        expect((await s.book(id)).total).toBe(520);
      },
      60_000,
    );

    it("a, b saved at 18.00, c, a: the newest move that left acme-a", async () => {
      const s = await business();
      const id = await s.make("draft, no order");
      await s.move(id, s.b);
      await s.useAll(id);
      await s.move(id, s.c);
      expect((await s.shown(id))[0]).toEqual({ was: 18, reason: null, price: 17 });
      await s.move(id, s.a);
      expect((await s.shown(id))[0]).toEqual({ was: 18, reason: null, price: 20, back: true });
    }, 60_000);

    it.each([
      ["", false],
      [", its lines made again under new ids at acme-b", true],
    ])(
      "a, b by mistake%s, a at 19.00, b: 18.00 is acme-b's; the 20.00 it came with was acme-a's",
      async (_how, again) => {
        const s = await business();
        const id = await s.make("draft, no order");
        await s.move(id, s.b);
        if (again)
          for (const l of (await s.read(id)).items)
            await s.prisma.invoiceItem.update({ where: { id: l.id }, data: { id: `${l.id}-2` } });
        await s.move(id, s.a);
        await s.save(id, (l) => (l.productId === s.cola.id ? { unitPrice: 19 } : {}));
        await s.move(id, s.b);
        expect((await s.shown(id))[0]).toMatchObject({ was: 19, price: 18 });
        expect(await s.book(id)).toMatchObject({ total: 515, prices: [19, 24, 120] });
        await s.useAll(id); // Cola: 95.00 becomes 90.00, not 100.00
        expect(await s.book(id)).toMatchObject({ total: 489, prices: [18, 22.8, 114] });
      },
      60_000,
    );

    it("a, b, a, b untouched: acme-b's own prices, as on the first move", async () => {
      const s = await business();
      const id = await s.make("draft, no order");
      for (const to of [s.b, s.a, s.b]) await s.move(id, to);
      expect(await s.shown(id)).toEqual(MOVED);
    }, 60_000);

    it("a, b saved at 18.00, a untouched, b, a: the 20.00 set at acme-a, not the 18.00 that passed through", async () => {
      const s = await business();
      const id = await s.make("draft, no order");
      await s.move(id, s.b);
      await s.useAll(id);
      for (const to of [s.a, s.b, s.a]) await s.move(id, to);
      expect((await s.shown(id))[0]).toEqual({ was: 18, reason: null, price: 20, back: true });
    }, 60_000);

    it("a move from before the prices were written down: this customer's price only", async () => {
      const s = await business();
      const id = await s.make("draft, no order");
      await s.move(id, s.b);
      const row = await s.prisma.auditLog.findFirst({
        where: { entityId: id, action: "invoice.customer-changed" },
      });
      const { extra: _extra, ...meta } = row.meta;
      await s.prisma.auditLog.update({ where: { id: row.id }, data: { meta } });
      expect(await s.shown(id)).toEqual([{ price: 18 }, { price: 22.8 }, { price: 114 }]);
    }, 60_000);
  });

  it("a clerk who can't change prices: the customer's own price only, and no way back that the save would refuse", async () => {
    const s = await business();
    const id = await s.make("draft, no order");
    await s.move(id, s.b);
    expect(await s.shown(id, s.clerk)).toEqual(MOVED);
    await s.useAll(id, s.clerk);
    expect((await s.book(id)).total).toBe(489);
    expect((await s.shown(id, s.clerk))[0]).toMatchObject({ was: 20, price: 18, left: true });
    expect((await s.shown(id))[0]).not.toHaveProperty("left");
    await expect(
      s.save(id, (l) => (l.productId === s.cola.id ? { unitPrice: 20 } : {}), s.clerk),
    ).rejects.toMatchObject({ status: 403 });
    await s.move(id, s.a); // Cola's 20.00 was typed there; Gum's 24.00 is acme-a's own
    const [cola, gum] = await s.shown(id, s.clerk);
    expect(cola).toMatchObject({ price: 20, back: true, left: true });
    expect(gum).toEqual({ was: 22.8, reason: null, price: 24, back: true });
    await s.useAll(id, s.clerk);
    expect(await s.book(id)).toMatchObject({ prices: [18, 24, 120] });
  }, 60_000);

  it("a sent invoice of 0.00: named only, because it can't go back to zero", async () => {
    const s = await business();
    const id = await s.plain(
      [{ productId: s.cola.id, qty: 5, unitPrice: 17, discount: 85, subtotal: 0 }],
      { status: "SENT" },
    );
    await s.move(id, s.b);
    expect(await s.shown(id)).toEqual([{ was: 17, reason: null, price: 18, left: true }]);
  }, 60_000);

  it("T7: two lines of one product keep their own; a swapped product and a Case turned into pieces have none", async () => {
    const s = await business();
    const cola = (unitPrice: number) => ({
      productId: s.cola.id,
      qty: 1,
      unitPrice,
      subtotal: unitPrice,
    });
    const id = await s.plain([
      cola(10),
      cola(9),
      { productId: s.cola.id, qty: 1, unitPrice: 8, subtotal: 8, description: "to swap" },
      {
        productId: s.water.id,
        qty: 24,
        boxes: 1,
        pieces: 0,
        unitsPerBox: 24,
        unitLabel: "Case",
        unitPrice: 120,
        subtotal: 120,
      },
    ]);
    await s.move(id, s.b);
    const rows = await s.prisma.invoiceItem.findMany({
      where: { invoiceId: id },
      orderBy: { position: "asc" },
    });
    await s.prisma.invoiceItem.update({
      where: { id: rows[2].id },
      data: { productId: s.gum.id, unitsPerBox: 12, boxes: 0, pieces: 12, qty: 12 },
    });
    await s.prisma.invoiceItem.update({
      where: { id: rows[3].id },
      data: {
        unitLabel: null,
        unitsPerBox: null,
        boxes: null,
        pieces: null,
        unitPrice: 5,
        subtotal: 120,
      },
    });
    const { movedPrices } = await s.read(id);
    const was = (i: number) => movedPrices.find((p: MovedPrice) => p.id === rows[i].id).was;
    expect([0, 1, 2, 3].map(was)).toEqual([10, 9, undefined, undefined]);
  }, 60_000);

  it("T7: on a sale, two lines of one product: the one made again is found by its order line", async () => {
    const s = await business();
    const id = await s.sell(true, [
      { productId: s.cola.id, qty: 1, unitPrice: 10 },
      { productId: s.gum.id, qty: 12, boxes: 1, pieces: 0 },
      { productId: s.cola.id, qty: 1, unitPrice: 9, notes: "second" },
    ]);
    await s.move(id, s.b);
    const before = (await s.read(id)).items;
    await s.save(id, (l) => (Number(l.unitPrice) === 9 ? { unitPrice: 8.5 } : {}));
    const after = await s.read(id);
    const wasOf = (price: number) => {
      const line = after.items.find((l: any) => Number(l.unitPrice) === price);
      return after.movedPrices.find((p: MovedPrice) => p.id === line.id).was;
    };
    expect(before).toHaveLength(3);
    expect([wasOf(10), wasOf(8.5)]).toEqual([10, 9]);
  }, 60_000);

  describe("T6: left out, named without a button", () => {
    /** One stored line of acme-a's draft, moved to acme-b; its row of `movedPrices`. */
    const rowOf = async (
      line: (s: any) => object,
      then?: (s: any, id: string) => Promise<unknown>,
    ) => {
      const s = await business();
      const id = await s.plain([
        { qty: 10, unitPrice: 20, subtotal: 200, productId: s.cola.id, ...line(s) },
      ]);
      await s.move(id, s.b);
      await then?.(s, id);
      return { s, id, row: (await s.read(id)).movedPrices[0] };
    };
    const water = (s: any) => ({
      productId: s.water.id,
      qty: 24,
      boxes: 1,
      pieces: 0,
      unitsPerBox: 24,
      unitLabel: "Case",
      unitPrice: 120,
      subtotal: 120,
    });
    const gum = (s: any) => ({
      productId: s.gum.id,
      qty: 12,
      boxes: 1,
      pieces: 0,
      unitsPerBox: 12,
      unitPrice: 24,
      subtotal: 24,
    });
    const TAX = {
      categoryTaxType: "PERCENT_OF_SALE",
      categoryTaxRate: 0.1,
      categoryPriceIncludesTax: false,
      categoryTaxAmount: 20,
    };
    const category = async (s: any, id: string, trio: object) => {
      const { id: trackedCategoryId } = await s.prisma.trackedCategory.create({
        data: { tenantId: s.tenantId, name: "Acme tax", taxType: "PERCENT_OF_SALE", rate: 0.1 },
      });
      await s.prisma.invoiceItem.updateMany({
        where: { invoiceId: id },
        data: { trackedCategoryId, categoryTaxAmount: 20, ...trio },
      });
    };

    it.each<[string, (s: any) => object, ((s: any, id: string) => Promise<unknown>)?]>([
      ["free items (200.00; Undo would make it 220.00)", () => ({ qty: 11, promoFreeUnits: 1 })],
      ["a promotion price", () => ({ priceType: "PROMO" })],
      ["0.00", () => ({ unitPrice: 0, subtotal: 0 })],
      [
        "an amount its own figures don't give (33.33 against 33.34)",
        () => ({ qty: 1, unitPrice: 33.33, subtotal: 33.34 }),
      ],
      ["a discount above the new amount", () => ({ qty: 1, discount: 19, subtotal: 1 })],
      [
        "T6b: 24 pieces at 2.00 without a box size on a boxed product (547.20 by the box price)",
        (s) => ({ productId: s.gum.id, qty: 24, unitPrice: 2, subtotal: 48 }),
      ],
      [
        "the box size changed",
        gum,
        (s) => s.prisma.product.update({ where: { id: s.gum.id }, data: { unitsPerBox: 10 } }),
      ],
      [
        "the unit is gone",
        water,
        (s) => s.prisma.productUnit.deleteMany({ where: { productId: s.water.id } }),
      ],
      [
        "the unit was resized",
        water,
        (s) =>
          s.prisma.productUnit.updateMany({
            where: { productId: s.water.id },
            data: { factorToBase: 12 },
          }),
      ],
      [
        "no price on file",
        () => ({}),
        (s) =>
          s.prisma.product.update({
            where: { id: s.cola.id },
            data: { pricePerUnit: 0, priceTier2: 0, priceTier3: 0, priceTier4: 0 },
          }),
      ],
      ["category tax without a stored rate", () => ({}), (s, id) => category(s, id, {})],
      [
        "category tax its stored rate doesn't give",
        () => ({}),
        (s, id) => category(s, id, { ...TAX, categoryTaxAmount: 19 }),
      ],
    ])(
      "%s",
      async (...[, line, then]) => {
        const { row } = await rowOf(line, then);
        expect(row).toMatchObject({ was: expect.any(Number), left: true });
      },
      60_000,
    );

    it("category tax with its stored rate is offered", async () => {
      const { row } = await rowOf(
        () => ({}),
        (s, id) => category(s, id, TAX),
      );
      expect(row).toEqual({ id: expect.any(String), was: 20, reason: null, price: 18 });
    }, 60_000);

    it("a credit memo on the line", async () => {
      const { row } = await rowOf(
        () => ({}),
        async (s, id) => {
          const { id: invoiceItemId } = await s.prisma.invoiceItem.findFirstOrThrow({
            where: { invoiceId: id },
          });
          await s.prisma.creditNote.create({
            data: {
              tenantId: s.tenantId,
              customerId: s.b,
              invoiceId: id,
              creditNoteNumber: `CM-${randomUUID()}`,
              amount: 20,
              reason: "damaged",
              items: { create: [{ tenantId: s.tenantId, invoiceItemId, qty: 1 }] },
            },
          });
        },
      );
      expect(row).toMatchObject({ was: 20, price: 18, left: true });
    }, 60_000);

    it("goods returned on the sale", async () => {
      const s = await business();
      const id = await s.make("sent sale");
      await s.move(id, s.b);
      const { orderId } = await s.prisma.invoice.findUniqueOrThrow({ where: { id } });
      await s.prisma.return.create({
        data: {
          tenantId: s.tenantId,
          orderId,
          customerId: s.b,
          returnNumber: `RET-${randomUUID()}`,
          kind: "INLINE",
          status: "PROCESSED",
          reason: "DAMAGED",
          items: {
            create: [
              {
                tenantId: s.tenantId,
                productId: s.cola.id,
                qty: 1,
                sourceOrderId: orderId,
                unitPrice: 20,
                subtotal: 20,
              },
            ],
          },
        },
      });
      const [cola, gumRow] = await s.shown(id);
      expect(cola).toMatchObject({ left: true });
      expect(gumRow).not.toHaveProperty("left");
    }, 60_000);

    it("a line discount on an invoice with an order: goes when W-3647 is on master", async () => {
      const s = await business();
      const id = await s.make("sent sale");
      await s.move(id, s.b);
      await s.prisma.invoiceItem.updateMany({
        where: { invoiceId: id, productId: s.cola.id },
        data: { discount: 10, subtotal: 90 },
      });
      expect((await s.shown(id))[0]).toMatchObject({ was: 20, left: true });
    }, 60_000);

    it("a charge has no row, and a VOID invoice has none at all", async () => {
      const s = await business();
      const id = await s.plain([
        { productId: s.cola.id, qty: 1, unitPrice: 20, subtotal: 20 },
        { qty: 1, unitPrice: 5, subtotal: 5, description: "Delivery" },
      ]);
      await s.move(id, s.b);
      expect((await s.read(id)).movedPrices).toHaveLength(1);
      await s.prisma.invoice.update({ where: { id }, data: { status: "VOID" } });
      expect(await s.read(id)).not.toHaveProperty("movedPrices", expect.anything());
    }, 60_000);
  });
});
