/**
 * W-3158, real Postgres: on a delivered sale, goods leave the shelf once. A line taken off and its product added again, in any
 * count or pack, books only what the document says beyond what already left. Bills, orders and credits stay as on master.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-w3158-<run>-<n>` tenants approved by `assertTestTenant`.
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
import { describeDb } from "../../common/testing/db-spec";
import { ReturnsService } from "../../returns/returns.service";
import { CreditNotesService } from "../../credit-notes/credit-notes.service";
import { NumberingService } from "../../import/numbering.service";
import { RegulatedLedgerService } from "../../regulated/regulated-ledger.service";
import { CommissionEngineService } from "../../sales-agents/commission-engine.service";
import { IdempotencyService } from "../../common/idempotency.service";
import { EncryptionService } from "../../common/encryption.service";
import { SystemConfigService } from "../../system-config/system-config.service";
import { InlineReturnsQuoteService } from "../../returns/inline-returns-quote.service";
import { InlineReturnsService } from "../../returns/inline-returns.service";
import { orderGoodsOut } from "../../orders/goods-already-out";
import { goodsOutNotes, type EditedLine } from "../../../../web/lib/goods-already-out";
import { buildInvoiceLedHarness } from "./testing/invoice-led-db-harness";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

const SHELF = 1000;
const RUN = randomUUID().slice(0, 8);
let tenantSeq = 0;

interface Line {
  /** In pieces (a box or Case line: the pieces of its split). */
  qty: number;
  price: number;
  subtotal?: number;
  /** The stored delivered count; absent = none on record. */
  count?: number;
  boxes?: number;
  pack?: number;
  /** The product of an earlier line (its index). */
  sameAs?: number;
}
type Answer = "KEPT" | "CAME_BACK";

describeDb("W-3158: a taken-off delivered line added again, real Postgres", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  const createdTenantIds: string[] = [];

  async function cleanupTenant(tenantId: string): Promise<void> {
    const w = { where: { tenantId } };
    await h.prisma.regulatedSalesLedger.deleteMany(w);
    await h.prisma.auditLog.deleteMany(w);
    await h.prisma.systemConfig.deleteMany(w);
    await h.prisma.stockMovement.deleteMany(w);
    await h.prisma.deliveryMutation.deleteMany(w);
    await h.prisma.driver.deleteMany(w);
    await h.prisma.recipeComponent.deleteMany(w);
    await h.prisma.recipe.deleteMany(w);
    await h.prisma.creditNote.deleteMany(w);
    await h.prisma.return.deleteMany(w);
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
  }, 120_000);

  afterAll(async () => {
    for (const tenantId of createdTenantIds) await cleanupTenant(tenantId).catch(() => undefined);
    await h?.prisma.$disconnect();
  }, 120_000);

  /** One sale with one SENT invoice billing every line. Every product starts at SHELF on the shelf, less what the sale took. */
  async function seed(lines: Line[], opts: { on?: boolean; status?: string } = {}) {
    const { prisma } = h;
    tenantSeq += 1;
    const slug = assertTestTenant(`qa-w3158-${RUN}-${tenantSeq}`, "stamped-cut-readd.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `w3158 ${slug}` } })).id;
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
      const productId =
        l.sameAs != null
          ? products[l.sameAs]
          : (
              await prisma.product.create({
                data: {
                  name: `P${n} ${slug}`,
                  unit: "ea",
                  pricePerUnit: l.price,
                  currentStock: SHELF,
                  tenantId,
                  ...(l.pack ? { unitsPerBox: l.pack } : {}),
                },
              })
            ).id;
      products.push(productId);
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
          ...split,
        },
      });
      ids.push(li.id);
      await h.bookSale(tenantId, order.id, [
        { productId, qty: l.pack && !l.boxes ? l.qty * l.pack : l.qty },
      ]);
    }
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderId: order.id,
        invoiceNumber: `INV-W3158-${RUN}-${tenantSeq}`,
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
            ...(l.boxes ? { boxes: l.boxes, pieces: 0, unitsPerBox: l.pack } : {}),
          })),
        } as any,
      },
    });
    const admin = await user("a", "TENANT_ADMIN");
    const principal = () =>
      ({
        sub: admin,
        username: `a-${slug}`,
        role: "TENANT_ADMIN",
        status: "ACTIVE",
        forcePasswordChange: false,
        tenantId,
        tenantSlug: slug,
      }) as JwtPayload;
    return { tenantId, order, ids, products, invoice, principal };
  }
  type Seeded = Awaited<ReturnType<typeof seed>>;

  /** The invoice's lines as the edit screen sends them back. */
  async function body(s: Seeded, answers?: Record<number, Answer>) {
    const rows = await h.prisma.invoiceItem.findMany({ where: { invoiceId: s.invoice.id } });
    const inv = await h.prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice.id } });
    return {
      expectedUpdatedAt: inv.updatedAt.toISOString(),
      items: rows.map((r) => ({
        id: r.id,
        productId: r.productId ?? undefined,
        description: r.description,
        qty: Number(r.qty),
        unitPrice: Number(r.unitPrice),
        ...(r.boxes != null ? { boxes: r.boxes, pieces: r.pieces } : {}),
      })),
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
  /** 144 handed over at pickup: stamped, no delivery rows. */
  const SOLD: Line = { qty: 144, price: 2.5, count: 144 };
  const OTHER: Line = { qty: 5, price: 2, count: 5 };
  const CASE: Line = { qty: 144, price: 360, subtotal: 360, count: 144, boxes: 1, pack: 144 };
  const sale = async (first: Line, on: boolean, status?: string) => {
    const s = await seed([first, OTHER], { on, status });
    await invoiceTo(s, "DRAFT");
    return s;
  };
  const invoiceTo = (s: Seeded, status: "DRAFT" | "SENT") =>
    h.prisma.invoice.update({ where: { id: s.invoice.id }, data: { status } });
  const send = (s: Seeded) => as(s, () => h.invoicesService.send(s.invoice.id));
  const orderTo = (s: Seeded, status: string) =>
    h.prisma.order.update({ where: { id: s.order.id }, data: { status: status as any } });
  /** What the draft bills of the product: `rows` maps its rows (null: off), `add` types new ones. */
  async function edit(
    s: Seeded,
    rows: (row: any) => any,
    add: Record<string, unknown>[] = [],
    answers?: Record<number, Answer>,
  ) {
    const dto: any = await body(s, answers);
    dto.items = dto.items.flatMap((i: any) =>
      i.productId === s.products[0] ? (rows(i) ?? []) : i,
    );
    for (const line of add)
      dto.items.push({ productId: s.products[0], description: "P0", unitPrice: 2.5, ...line });
    return as(s, () => h.invoicesService.update(s.invoice.id, dto, s.principal()));
  }
  const same = (row: any) => row;
  const off = (s: Seeded) => edit(s, () => null);
  const add = (s: Seeded, qty: number, more: object = {}) => edit(s, same, [{ qty, ...more }]);
  const setTo = (s: Seeded, qty: number) => edit(s, (row) => ({ ...row, qty }));
  const linesOf = (s: Seeded) =>
    h.prisma.orderItem.findMany({
      where: { orderId: s.order.id, productId: s.products[0] },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
  const liveLine = async (s: Seeded) =>
    (await linesOf(s)).filter((l) => l.status !== "CANCELLED").at(-1)!;
  const orderEdit = (s: Seeded, item: Record<string, unknown>) =>
    as(s, () =>
      h.orders.updateOrderItems(
        s.order.id,
        { replaceAll: false, items: [item] } as any,
        s.principal(),
      ),
    );
  const orderAdd = (s: Seeded, qty: number) =>
    orderEdit(s, { productId: s.products[0], qty, unitPrice: 2.5 });
  /** Pieces of a product off the shelf since it stood at SHELF. */
  const gone = async (s: Seeded, product = 0) =>
    SHELF -
    Number(
      (await h.prisma.product.findUniqueOrThrow({ where: { id: s.products[product] } }))
        .currentStock,
    );
  const billed = async (s: Seeded) =>
    (
      await h.prisma.invoiceItem.findMany({
        where: { invoiceId: s.invoice.id, productId: s.products[0] },
      })
    ).reduce((n, r) => n + Number(r.qty), 0);
  /** A return of the product through the order door, received back to stock. */
  async function giveBack(s: Seeded, qty: number) {
    const returns: any = h.module.get(ReturnsService);
    const line = await liveLine(s);
    const r: any = await as(s, () =>
      returns.create(
        {
          orderId: s.order.id,
          reason: "EXCESS_ORDER",
          items: [{ productId: s.products[0], orderItemId: line.id, qty, restock: true }],
        },
        s.principal().sub,
        "TENANT_ADMIN",
      ),
    );
    await as(s, () => returns.approve(r.id));
    await as(s, () => returns.receive(r.id, s.principal().sub, { restock: true }));
    return as(s, () => returns.findOne(r.id)) as Promise<any>;
  }

  describe.each([false, true])("invoice-led switch on: %s", (on) => {
    /** [name, what is done, pieces out of the shelf, pieces on the bill, the sold line, the order's status] */
    type Case = [string, (s: Seeded) => Promise<unknown>, number, number, Line?, string?];
    it.each<Case>([
      [
        "off, saved, 48 back: 144 left",
        async (s) => void (await off(s), await add(s, 48)),
        144,
        48,
      ],
      ["off, saved, 144 back", async (s) => void (await off(s), await add(s, 144)), 144, 144],
      [
        "off, saved, 200 back: 56 more leave",
        async (s) => void (await off(s), await add(s, 200)),
        200,
        200,
      ],
      [
        "off and on three times (144, 48, 100)",
        async (s) => {
          for (const qty of [144, 48, 100]) {
            await off(s);
            await add(s, qty);
          }
        },
        144,
        100,
      ],
      [
        "off, 48 back, that line to 144, then to 200",
        async (s) => {
          await off(s);
          await add(s, 48);
          await setTo(s, 144);
          expect(await gone(s)).toBe(144);
          await setTo(s, 200);
        },
        200,
        200,
      ],
      [
        "off the invoice, 48 added on the order page",
        async (s) => void (await off(s), await orderAdd(s, 48)),
        144,
        48,
      ],
      [
        "100 returned, off, 48 back: 4 more leave, 48 net out",
        async (s) => {
          await giveBack(s, 100);
          await off(s);
          await add(s, 48);
        },
        48,
        48,
      ],
      [
        "1 case of 144 off, pack now 12, 4 cases back",
        async (s) => {
          await h.prisma.product.update({
            where: { id: s.products[0] },
            data: { unitsPerBox: 12 },
          });
          await off(s);
          await add(s, 48, { boxes: 4, pieces: 0, unitPrice: 30 });
        },
        144,
        48,
        CASE,
      ],
      [
        "two saves at once each add 48",
        async (s) => {
          await off(s);
          await Promise.allSettled([add(s, 48), add(s, 48)]);
        },
        144,
        48,
      ],
      [
        "off and 48 added in one save",
        async (s) => void (await edit(s, () => null, [{ qty: 48 }])),
        144,
        48,
      ],
      [
        "no delivered count on record: off, 48 back",
        async (s) => void (await off(s), await add(s, 48)),
        144,
        48,
        { qty: 144, price: 2.5 },
      ],
      // the same as on master
      ["144 to 200 in place", (s) => setTo(s, 200), 200, 200],
      ["144 to 48 and back", async (s) => void (await setTo(s, 48), await setTo(s, 144)), 144, 144],
      ["48 more beside the 144", (s) => add(s, 48), 192, 192],
      [
        "48 added first, the 144 taken off afterwards",
        async (s) => void (await add(s, 48), await edit(s, (r) => (r.qty === 48 ? r : null))),
        192,
        48,
      ],
      [
        "not delivered yet: off and 48 back on the order page",
        async (s) => {
          await orderEdit(s, { id: s.ids[0], action: "DELETE" });
          await orderAdd(s, 48);
        },
        48,
        0,
        { ...SOLD, count: 0 },
        "CONFIRMED",
      ],
      [
        "partly delivered, 25 of 40: off, 40 back",
        async (s) => void (await off(s), await add(s, 40)),
        65,
        40,
        { ...SOLD, qty: 40, count: 25 },
        "PARTIALLY_DELIVERED",
      ],
      [
        "off, order reopened, 48 added on the order page",
        async (s) => void (await off(s), await orderTo(s, "CONFIRMED"), await orderAdd(s, 48)),
        192,
        0,
      ],
    ])(
      "%s",
      async (_name, act, out, bill, line = SOLD, status) => {
        const s = await sale(line, on, status);
        await act(s);
        expect({ out: await gone(s), other: await gone(s, 1) }).toEqual({ out, other: 5 });
        if (bill) expect(await billed(s)).toBe(bill);
      },
      90_000,
    );

    it("a product made of others: 12 mixed cases off, 5 back, books the mix once and no component", async () => {
      const s = await sale({ ...CASE, boxes: 12, pack: 12, price: 30 }, on);
      const [mix, part] = s.products;
      const tenantId = s.tenantId;
      await h.prisma.product.update({ where: { id: mix }, data: { kind: "RECIPE" } });
      const recipe = await h.prisma.recipe.create({
        data: {
          tenantId,
          productId: mix,
          familyProductId: part,
          version: 1,
          unitsPerPack: 12,
          status: "ACTIVE",
          activeFor: mix,
        },
      });
      await h.prisma.recipeComponent.create({
        data: { tenantId, recipeId: recipe.id, componentProductId: part, qty: 12 },
      });
      await off(s);
      await add(s, 60, { boxes: 5, pieces: 0, unitPrice: 30 });
      expect([await gone(s), await gone(s, 1), await billed(s)]).toEqual([144, 5, 60]);
    }, 90_000);

    /** What a visit wrote: a delivery row per line, the driver's count on the line. */
    async function visit(s: Seeded, count: number, at = 0) {
      const { tenantId } = s;
      const userId = s.principal().sub;
      const driver = await h.prisma.driver.create({ data: { userId, tenantId } });
      await h.prisma.deliveryMutation.create({
        data: {
          tenantId,
          orderId: s.order.id,
          orderItemId: s.ids[at],
          productId: s.products[0],
          driverId: driver.id,
          type: count === 144 ? "DELIVERED" : count ? "PARTIAL" : "REFUSED",
          quantityDelivered: count,
        } as any,
      });
      await h.prisma.orderItem.update({
        where: { id: s.ids[at] },
        data: { deliveredQty: count },
      });
    }
    it("a driver's delivery: taking the line off is refused, as on master, and no stock moves", async () => {
      const s = await sale(SOLD, on);
      await visit(s, 144);
      await expect(off(s)).rejects.toMatchObject({ response: { code: "LINE_ALREADY_DELIVERED" } });
      expect([await gone(s), await billed(s)]).toEqual([144, 144]);
    }, 90_000);

    it("100 of 144 delivered, taken off, 120 back: the 44 may be on the truck, so 20 leave", async () => {
      const s = await sale({ ...SOLD, count: 100 }, on);
      await off(s);
      await add(s, 120);
      expect(await gone(s)).toBe(164);
      await send(s);
      expect((await giveBack(s, 44)).refundEstimate).toBe(110);
      expect([await gone(s), await billed(s)]).toEqual([120, 120]);
    }, 90_000);

    it("refused on the visit: off, 48 back, 48 returned, then the rest, as on master", async () => {
      const s = await sale(SOLD, on);
      await visit(s, 0);
      await off(s);
      await add(s, 48);
      expect(await gone(s)).toBe(192);
      await send(s);
      await giveBack(s, 48);
      expect(await gone(s)).toBe(144);
      await giveBack(s, 96);
      expect([await gone(s), await billed(s)]).toEqual([48, 48]);
    }, 90_000);

    it("refused on the visit: the bill to 48, then 60 in place, as on master", async () => {
      const s = await sale(SOLD, on);
      await visit(s, 0);
      await setTo(s, 48);
      await setTo(s, 60);
      expect([await gone(s), await billed(s)]).toEqual([156, 60]);
    }, 90_000);

    it("two lines of 144, one refused, one delivered: only the delivered one leaves goods over", async () => {
      const s = await seed([SOLD, OTHER, { ...SOLD, count: 0, sameAs: 0 }], { on });
      await invoiceTo(s, "DRAFT");
      await visit(s, 0, 2);
      await off(s);
      await add(s, 200);
      expect([await gone(s), await billed(s)]).toEqual([288 + 200 - 144, 200]);
    }, 90_000);

    it("a driver left 100 of 144: the bill to 100, then 120 in place, then 44 returned, as on master", async () => {
      const s = await sale(SOLD, on);
      await visit(s, 100);
      await setTo(s, 100);
      expect(await gone(s)).toBe(144);
      await setTo(s, 120);
      expect(await gone(s)).toBe(164);
      await send(s);
      expect((await giveBack(s, 44)).refundEstimate).toBe(110);
      expect([await gone(s), await billed(s)]).toEqual([120, 120]);
    }, 90_000);
  });

  it("off a sent invoice with 'customer has them', 48 back, switches on", async () => {
    const s = await seed([SOLD, OTHER]);
    await edit(s, () => null, [], { 0: "KEPT" });
    await edit(s, same, [{ qty: 48 }]);
    expect([await gone(s), await billed(s)]).toEqual([144, 48]);
  }, 90_000);

  it("off a sent invoice with 'came back', 48 back, switches on: the shelf had them, 48 leave", async () => {
    const s = await seed([SOLD, OTHER]);
    await edit(s, () => null, [], { 0: "CAME_BACK" });
    expect(await gone(s)).toBe(0);
    await edit(s, same, [{ qty: 48 }]);
    expect([await gone(s), await billed(s)]).toEqual([48, 48]);
  }, 90_000);

  it("'never left' answered on a kept cut, then undone: the pieces leave again", async () => {
    const s = await seed([SOLD, OTHER]);
    const answer = (deliveredTo: number) =>
      orderEdit(s, { id: s.ids[0], deliveredTo, deliveredReason: "checked" });
    await edit(s, (row) => ({ ...row, qty: 100 }), [], { 0: "KEPT" });
    expect(await gone(s)).toBe(144);
    await answer(100);
    expect(await gone(s)).toBe(100);
    await answer(144);
    expect(Number((await linesOf(s))[0].deliveredQty)).toBe(144);
    expect(await gone(s)).toBe(144);
  }, 90_000);

  it("the same undo with another line of the product struck earlier", async () => {
    const s = await sale(SOLD, true);
    await off(s);
    await add(s, 144);
    await send(s);
    const row = await liveLine(s);
    const answer = (deliveredTo: number) =>
      orderEdit(s, { id: row.id, deliveredTo, deliveredReason: "checked" });
    s.ids[0] = row.id;
    await edit(s, (r) => ({ ...r, qty: 100 }), [], { 0: "KEPT" });
    expect(await gone(s)).toBe(144);
    await answer(100);
    expect(await gone(s)).toBe(100);
    await answer(144);
    expect(await gone(s)).toBe(144);
  }, 90_000);

  /** Goods booked once are billed once: a piece beyond the bill is taken back at 0.00, at both doors (master's figures). */
  describe("returned after off and on again", () => {
    const inlineDoor = () => {
      const gateway: any = new Proxy(
        {},
        { get: (_t, p) => (p === "then" ? undefined : () => undefined) },
      );
      const credits = new CreditNotesService(
        h.prisma,
        gateway,
        h.module.get(RegulatedLedgerService),
        h.module.get(CommissionEngineService),
        h.module.get(NumberingService),
      );
      const config = new SystemConfigService(
        h.prisma,
        new EncryptionService({ get: () => "" } as any),
      );
      return Object.assign(Object.create(InlineReturnsService.prototype), {
        prisma: h.prisma,
        gateway,
        ledger: h.module.get(RegulatedLedgerService),
        creditNotes: credits,
        numbering: { reserveNext: async () => `W3158-${randomUUID()}` },
        addonService: { hasAddon: async () => true },
        quoteService: new InlineReturnsQuoteService(h.prisma, config),
        idempotency: new IdempotencyService(),
      }) as any;
    };
    const credited = async (s: Seeded) =>
      (await h.prisma.creditNote.findMany({ where: { tenantId: s.tenantId } })).reduce(
        (n, c) => n + Math.round(Number(c.amount) * 100),
        0,
      ) / 100;
    /** `[quoted, credited]` of one inline return. */
    async function inline(s: Seeded, qty: number, pack?: number) {
      const before = await credited(s);
      const dto = {
        customerId: s.order.customerId,
        orderId: s.order.id,
        items: [
          {
            productId: s.products[0],
            qty,
            boxes: pack ? Math.floor(qty / pack) : 0,
            pieces: pack ? qty % pack : qty,
          },
        ],
      };
      const door = inlineDoor();
      const quote: any = await as(s, () => door.quoteService.quote(dto, s.principal()));
      await as(s, () =>
        door.capture(
          { ...dto, returnKey: `w3158-${randomUUID()}`, resolution: "STORE_CREDIT" },
          s.principal(),
        ),
      );
      return [quote.total, Math.round(((await credited(s)) - before) * 100) / 100];
    }
    const FORTY: Line = { qty: 40, price: 2, count: 40 };
    const FOUR: Line = { qty: 4, price: 5, count: 4 };
    const BOXES: Line = { qty: 24, price: 12, count: 24, boxes: 2, pack: 12, subtotal: 24 };
    async function offAndOn(first: Line) {
      const s = await sale(first, false);
      await off(s);
      const split = first.boxes ? { boxes: first.boxes, pieces: 0 } : {};
      await add(s, first.qty, { unitPrice: first.price, ...split });
      await send(s);
      expect(await gone(s)).toBe(first.qty);
      return s;
    }

    it.each<[string, Line, number, number]>([
      ["41 of 40 at 2.00", FORTY, 41, 80],
      ["5 of 4 at 5.00", FOUR, 5, 20],
      ["25 of 24 in 2 boxes", BOXES, 25, 24],
    ])(
      "%s: the same credit at both doors",
      async (_name, first, qty, money) => {
        expect(await inline(await offAndOn(first), qty, first.pack)).toEqual([money, money]);
        expect((await giveBack(await offAndOn(first), qty)).refundEstimate).toBe(money);
      },
      120_000,
    );

    it("40, then 40 again inline: 80.00, then 0.00 with no reason asked", async () => {
      const s = await offAndOn(FORTY);
      expect(await inline(s, 40)).toEqual([80, 80]);
      expect(await inline(s, 40)).toEqual([0, 0]);
    }, 120_000);

    it("144 off and on, sent, 145 returned: accepted at both doors for 360.00", async () => {
      expect(await inline(await offAndOn(SOLD), 145)).toEqual([360, 360]);
      expect((await giveBack(await offAndOn(SOLD), 145)).refundEstimate).toBe(360);
    }, 120_000);
  });

  /** The note both edit pages show before Save (the pages' own function on the read's figures) beside what the save books. */
  describe("the note says what the save does", () => {
    type Page = "invoice" | "order";
    /** `keep`: the product's stored rows after the edit (null: off, absent: untouched); `added`: a new row's pieces. */
    type Edit = { keep?: number | null; added?: number };

    async function noteThenSave(s: Seeded, page: Page, { keep, added }: Edit, answers?: any) {
      const { status } = await h.prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice.id } });
      const door = page === "order" ? page : status === "DRAFT" ? "draft" : "sent";
      const [productId] = s.products;
      const { unitsPerBox } = await h.prisma.product.findUniqueOrThrow({
        where: { id: productId },
      });
      const pack = Number(unitsPerBox ?? 0);
      // what both pages send for a count: pieces, and for a line sold in boxes its boxes and loose pieces too
      const count = (qty: number) =>
        pack > 1 ? { qty, boxes: Math.floor(qty / pack), pieces: qty % pack } : { qty };
      const unitPrice = pack > 1 ? 30 : 2.5;
      const read = () => as(s, () => orderGoodsOut(h.prisma, s.order.id, door));
      const stored: any[] =
        page === "order"
          ? (await linesOf(s)).filter((l) => l.status !== "CANCELLED")
          : await h.prisma.invoiceItem.findMany({ where: { invoiceId: s.invoice.id, productId } });
      const row = (id: string, pieces?: number): EditedLine => ({
        ...{ key: id, id, productId, name: "P0", pieces },
      });
      const lines = keep === null ? [] : stored.map((l) => row(l.id, keep));
      if (added) lines.push(row("new", added));
      const before = await read();
      const was = await gone(s);
      const [note] = goodsOutNotes(before, stored, lines);
      const change = (l: any) =>
        keep === null
          ? { id: l.id, action: "CANCEL", ...(l.deliveredQty > 0 ? { deliveredTo: 0 } : {}) }
          : { id: l.id, action: "UPDATE", ...count(keep!), correctDelivered: true };
      if (page === "invoice")
        await edit(
          s,
          (r) => (keep === null ? null : { ...r, ...(keep ? count(keep) : {}) }),
          added ? [{ ...count(added), unitPrice }] : [],
          answers,
        );
      else
        await as(s, () =>
          h.orders.updateOrderItems(
            s.order.id,
            {
              replaceAll: false,
              items: [
                ...(keep === undefined ? [] : stored.map(change)),
                ...(added ? [{ productId, ...count(added), unitPrice }] : []),
              ],
            } as any,
            s.principal(),
          ),
        );
      const left = (await gone(s)) - was;
      const after = await read();
      const booked = (g: typeof after) => g.find((x) => x.productId === productId)!.booked;
      // the figure the message after Save reads is the shelf's own, whatever the note said
      expect(booked(after) - booked(before)).toBe(left);
      return { used: note?.used ?? 0, said: note?.left, left };
    }
    const both = ["invoice", "order"] as const;
    const none = async () => {};
    /** [name, done before, the edit, pieces used again, pieces that leave, the line sold] */
    type Case = [string, (s: Seeded) => Promise<unknown>, Edit, number, number, Line?];
    const anyPage: Case[] = [
      ["off, saved, then 48", off, { added: 48 }, 48, 0],
      ["off, saved, then 200", off, { added: 200 }, 144, 56],
      ["48 beside the 144", none, { added: 48 }, 0, 48],
      ["144 to 200 in place", none, { keep: 200 }, 0, 56],
      [
        "100 came back, off, then 48",
        async (s) => void (await giveBack(s, 100), await off(s)),
        { added: 48 },
        44,
        4,
      ],
      ["no count on record: off, then 48", off, { added: 48 }, 48, 0, { ...SOLD, count: 0 }],
    ];
    it.each([
      ...both.flatMap((page) => anyPage.map((c) => [page, ...c] as const)),
      ["invoice", "off and 48 in one save", none, { keep: null, added: 48 }, 48, 0],
      ["invoice", "off and 200 in one save", none, { keep: null, added: 200 }, 144, 56],
      [
        ...(["invoice", "100 of 144 on record: off and 120 in one save", none] as const),
        ...([{ keep: null, added: 120 }, 120, 0, { ...SOLD, count: 100 }] as const),
      ],
      ["order", "corrected off and 48 in one save", none, { keep: null, added: 48 }, 0, -96],
    ] as [Page, ...Case][])(
      "%s page: %s",
      async (page, _name, before, change, used, left, line = SOLD) => {
        const s = await sale(line, true);
        await before(s);
        const got = await noteThenSave(s, page, change);
        expect(got).toEqual({ used, said: used ? left : undefined, left });
      },
      90_000,
    );

    /** 144 taken off, the product added again and its count changed twice, each save as the page sends it. */
    const BOXED: Line = { qty: 144, price: 30, subtotal: 360, count: 144, boxes: 12, pack: 12 };
    const counts: [string, Line, number[]][] = [
      ["whole boxes", BOXED, [48, 60, 156]],
      ["boxes and pieces", BOXED, [51, 66, 149]],
      ["single pieces of a boxed product", BOXED, [5, 7, 150]],
      ["single pieces", SOLD, [48, 60, 150]],
    ];
    it.each(both.flatMap((page) => counts.map((c) => [page, ...c] as const)))(
      "%s page, %s: off, added again, changed twice",
      async (page, _name, line, [first, second, third]) => {
        const s = await sale(line, true);
        await off(s);
        const saves = [{ added: first }, { keep: second }, { keep: third }];
        const got: unknown[] = [];
        for (const change of saves) got.push(await noteThenSave(s, page, change));
        const over = third - 144;
        expect(got).toEqual([
          { used: first, said: 0, left: 0 },
          { used: second - first, said: 0, left: 0 },
          { used: third - second - over, said: over, left: over },
        ]);
        expect([await gone(s), await billed(s)]).toEqual([third, third]);
        const bill = await h.prisma.invoiceItem.findFirstOrThrow({
          where: { invoiceId: s.invoice.id, productId: s.products[0] },
        });
        expect(Number(bill.subtotal)).toBe(third * 2.5);
      },
      90_000,
    );

    it.each(counts)(
      "order page, %s: corrected off there, added again, changed twice: as new goods",
      async (_name, line, [first, second, third]) => {
        const s = await sale(line, true);
        expect(await noteThenSave(s, "order", { keep: null })).toMatchObject({ left: -144 });
        await noteThenSave(s, "order", { added: first });
        await noteThenSave(s, "order", { keep: second });
        await noteThenSave(s, "order", { keep: third });
        expect([await gone(s), await billed(s)]).toEqual([third, third]);
      },
      90_000,
    );

    it.each(both)(
      "off a SENT invoice with 'customer has them', then 48 on the %s page",
      async (page) => {
        const s = await seed([SOLD, OTHER]);
        await edit(s, () => null, [], { 0: "KEPT" });
        expect(await noteThenSave(s, page, { added: 48 })).toEqual({ used: 48, said: 0, left: 0 });
      },
      90_000,
    );

    it("off a SENT invoice and 48 in one save, answered 'came back': the note says 0, the shelf's own 96 back is what the message reads", async () => {
      const s = await seed([SOLD, OTHER]);
      const got = await noteThenSave(s, "invoice", { keep: null, added: 48 }, { 0: "CAME_BACK" });
      expect(got).toEqual({ used: 48, said: 0, left: -96 });
    }, 90_000);

    /** A driver left 100 of 144; the line is cut and the product added again in ONE save. */
    it.each<[string, Page, boolean, Edit, number, number]>([
      ["cut to 100, 50 added", "invoice", false, { keep: 100, added: 50 }, 44, 6],
      ["cut to 100, 20 added", "invoice", false, { keep: 100, added: 20 }, 20, 0],
      ["cut to 100, 50 added", "order", false, { keep: 100, added: 50 }, 0, 6],
      ["cut to 100, 20 added", "order", false, { keep: 100, added: 20 }, 0, -24],
      ["cut to 100, 50 added", "invoice", true, { keep: 100, added: 50 }, 0, 6],
    ])(
      "a short visit, %s, %s page (sent: %s)",
      async (_name, page, sent, change, used, left) => {
        const s = await sale(SOLD, true);
        if (sent) await invoiceTo(s, "SENT");
        const { tenantId } = s;
        const userId = s.principal().sub;
        const driver = await h.prisma.driver.create({ data: { userId, tenantId } });
        await h.prisma.deliveryMutation.create({
          data: {
            ...{ tenantId, orderId: s.order.id, orderItemId: s.ids[0], productId: s.products[0] },
            ...{ driverId: driver.id, type: "PARTIAL", quantityDelivered: 100 },
          } as any,
        });
        await h.prisma.orderItem.update({ where: { id: s.ids[0] }, data: { deliveredQty: 100 } });
        const got = await noteThenSave(s, page, change);
        expect(got).toEqual({ used, said: used ? left : undefined, left });
      },
      90_000,
    );
  });
});
