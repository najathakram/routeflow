/**
 * W-3300 (decision 2026-12-28), real Postgres: the nightly questions against sales made, edited, returned, voided and merged
 * by the real services. A planted fault is named, and `findAllOutOfStepOrders` as the job called it before stays silent on it.
 * Every road a person can take stays silent, with the invoice-led switch on and off. The stock question answers the
 * same ids as the script query it comes from. Runs only under `npm run local:test:db`.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));
import { randomUUID } from "crypto";
import { readFileSync } from "fs";
import path from "path";
import { describeDb } from "../common/testing/db-spec";
import { IdempotencyService } from "../common/idempotency.service";
import { ReturnsService } from "../returns/returns.service";
import { buildInvoiceLedHarness } from "./correction/testing/invoice-led-db-harness";
import { InvoiceSaleVoider } from "./correction/void-sale";
import { nightlyFindings } from "./nightly-checks";
import { findAllOutOfStepOrders } from "./out-of-step-finder";

const ROOT = path.resolve(__dirname, "../../../..");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let seq = 0;

describeDb("W-3300: the nightly questions", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    h.orders.systemConfig = {
      get: async (k: string) => (k === "settings.taxRate" ? "8" : null),
      getAll: async () => ({}),
    };
  }, 120_000);
  afterAll(async () => {
    await h?.prisma.$disconnect();
  });

  /** One business with 10,000 of each product on hand, and the steps a person can take on its sales. */
  async function shop(switchOn = true) {
    const p = h.prisma as any;
    seq += 1;
    const slug = assertTestTenant(`qa-w3300-${RUN}-${seq}`, "nightly-checks.db.spec.ts");
    const tenantId: string = (await p.tenant.create({ data: { slug, name: slug } })).id;
    if (switchOn) h.switchOn.add(tenantId);
    const user = async (tag: string, role: string): Promise<string> =>
      (
        await p.user.create({
          data: {
            email: `${tag}-${slug}@example.invalid`,
            username: `${tag}-${slug}`,
            role,
            tenantId,
          },
        })
      ).id;
    const userId = await user("c", "CUSTOMER");
    const customerId: string = (
      await p.customer.create({
        data: { userId, businessName: "Acme Retail", contactName: "T", tenantId },
      })
    ).id;
    const principal: any = {
      sub: await user("a", "TENANT_ADMIN"),
      username: `a-${slug}`,
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    };
    const product = async (tag: string, more = {}): Promise<string> => {
      const { id } = await p.product.create({
        data: {
          name: `${tag} ${slug}`,
          unit: "ea",
          pricePerUnit: 10,
          currentStock: 10000,
          tenantId,
          ...more,
        },
      });
      await p.stockMovement.create({
        data: { tenantId, productId: id, type: "ADJUSTMENT", quantity: 10000, reference: "OPEN" },
      });
      return id;
    };
    const A = await product("A");
    const B = await product("B", { unitsPerBox: 12, pricePerUnit: 24 });
    const inT = <T>(f: () => Promise<T>) => h.tenantCtx.run(tenantId, f);
    const sell = async (
      items: object[],
      more: object = { deliveredNow: true },
    ): Promise<string> => {
      await inT(() => h.orders.createSale({ customerId, items, ...more }, principal));
      return (await p.order.findFirst({ where: { tenantId }, orderBy: { createdAt: "desc" } })).id;
    };
    const inv = (orderId: string) =>
      p.invoice.findFirst({
        where: { orderId, status: { not: "VOID" } },
        include: { items: { orderBy: { id: "asc" } } },
      });
    /** Save the invoice with some fields of the product A line changed (its lines otherwise as stored), plus `extra` lines. */
    const save = async (orderId: string, change: object, answer?: string, extra: object[] = []) => {
      const i = await inv(orderId);
      const a = i.items.find((x: any) => x.productId === A);
      const items = i.items.map((x: any) => ({
        id: x.id,
        ...(x.productId ? { productId: x.productId } : {}),
        description: x.description,
        qty: Number(x.qty),
        unitPrice: Number(x.unitPrice),
        ...(x.boxes != null ? { boxes: x.boxes, pieces: x.pieces } : {}),
        ...(x === a ? change : {}),
      }));
      return inT(() =>
        h.invoicesService.update(
          i.id,
          {
            items: [...items, ...extra],
            ...(answer ? { shippedLines: [{ orderItemId: a.orderItemId, answer }] } : {}),
            expectedUpdatedAt: i.updatedAt.toISOString(),
          } as any,
          principal,
        ),
      );
    };
    const found = async () =>
      (await inT(() => nightlyFindings(h.prisma.forTenant(), tenantId))).filter(
        (f) => f.code !== "PARTIAL_OPEN" && f.code !== "DELIVERED_NOT_BILLED",
      );
    const codes = async () => (await found()).map((f) => `${f.code} ${f.id}`).sort();
    /** What the job asked before W-3300. */
    const before = () => findAllOutOfStepOrders(h.prisma as any, tenantId);
    return {
      p,
      slug,
      tenantId,
      customerId,
      principal,
      product,
      A,
      B,
      inT,
      sell,
      inv,
      save,
      found,
      codes,
      before,
    };
  }
  type Shop = Awaited<ReturnType<typeof shop>>;

  it("an invoice line of 36.00 on an order line of 40.00 is named twice: the line and the totals", async () => {
    const s = await shop();
    const o = await s.sell([{ productId: s.A, qty: 4 }]);
    expect(await s.codes()).toEqual([]);
    const i = await s.inv(o);
    await s.p.invoiceItem.update({
      where: { id: i.items[0].id },
      data: { unitPrice: 9, subtotal: 36 },
    });
    await s.p.invoice.update({ where: { id: i.id }, data: { subtotal: 36, total: 38.88 } });
    expect(await s.before()).toEqual([]);
    expect(await s.codes()).toEqual([`LINE_MONEY_DIFF ${o}`, `TOTALS_DIFF ${o}`]);
  });

  it("a sale whose stock rows are gone, count put back, is PIECES_OUT; a count off its rows is STOCK_DRIFT", async () => {
    const s = await shop();
    const o = await s.sell([{ productId: s.A, qty: 4 }]);
    await s.p.stockMovement.deleteMany({ where: { reference: `ORDER:${o}` } });
    await s.p.product.update({ where: { id: s.A }, data: { currentStock: 10000 } });
    expect(await s.codes()).toEqual([`PIECES_OUT ${o}`]);
    await s.p.product.update({ where: { id: s.A }, data: { currentStock: 9990 } });
    expect(await s.before()).toEqual([]);
    expect(await s.codes()).toEqual([`PIECES_OUT ${o}`, `STOCK_DRIFT ${s.A}`]);
    // the same product as the drift query every repair script reads
    const lib = readFileSync(path.join(ROOT, "apps/api/scripts/lib/stock-drift-sql.mjs"), "utf8");
    const sql = /DRIFTED_PRODUCTS_SQL = `([^`]+)`/.exec(lib)![1];
    const rows = await s.p.$queryRawUnsafe(sql, s.slug);
    expect(rows.map((r: any) => r.productId)).toEqual([s.A]);
  });

  const line = async (s: Shop, o: string) =>
    s.p.orderItem.findFirst({
      where: { orderId: o, productId: s.A, status: { not: "CANCELLED" } },
    });
  const voidWith = (answer: string) => async (s: Shop, o: string) => {
    const voider = new InvoiceSaleVoider(
      h.prisma,
      h.invoicesService,
      h.orders,
      h.orders.featureConfig,
      { emitOrderStatusChanged: () => undefined } as any,
      new IdempotencyService(),
    );
    const i = await s.inv(o);
    const dto = {
      expectedUpdatedAt: i.updatedAt.toISOString(),
      shippedLines: i.items
        .filter((x: any) => x.productId)
        .map((x: any) => ({ orderItemId: x.orderItemId, answer })),
      reason: "x",
    };
    await s.inT(() => voider.voidSale(i.id, dto as any, s.principal, randomUUID()));
  };
  const steps: Record<string, (s: Shop, o: string) => Promise<unknown>> = {
    return2: (s, o) =>
      s.inT(async () => {
        const returns = h.module.get(ReturnsService);
        const items = [{ productId: s.A, qty: 2 }];
        const r: any = await returns.create(
          { orderId: o, reason: "EXCESS_ORDER", items } as any,
          s.principal.sub,
          "TENANT_ADMIN" as any,
        );
        await returns.approve(r.id);
        await returns.receive(r.id, s.principal.sub, { restock: true } as any);
      }),
    orderPageQty: async (s, o) => {
      const items = [{ id: (await line(s, o)).id, qty: 9, correctDelivered: true }];
      await s.inT(() => h.orders.updateOrderItems(o, { items }, s.principal));
    },
    orderPagePrice: async (s, o) => {
      const items = [{ id: (await line(s, o)).id, unitPrice: 7 }];
      await s.inT(() => h.orders.updateOrderItems(o, { items }, s.principal));
    },
    packChange: (s) => s.p.product.update({ where: { id: s.B }, data: { unitsPerBox: 10 } }),
    cutKept: (s, o) => s.save(o, { qty: 3 }, "KEPT"),
    cutCameBack: (s, o) => s.save(o, { qty: 3 }, "CAME_BACK"),
    invoicePrice: (s, o) => s.save(o, { unitPrice: 8 }),
    invoiceRaise: (s, o) => s.save(o, { qty: 8 }),
    charge: (s, o) => s.save(o, {}, undefined, [{ description: "Delivery", qty: 1, unitPrice: 5 }]),
    voidCameBack: voidWith("CAME_BACK"),
    voidKept: voidWith("KEPT"),
    cancelOrder: (s, o) =>
      s.inT(() => h.orders.changeStatus(o, { status: "CANCELLED" }, s.principal)),
  };
  const walk = async (road: string, switchOn: boolean, more?: object) => {
    const s = await shop(switchOn);
    const o = await s.sell(
      [
        { productId: s.A, qty: 6 },
        { productId: s.B, qty: 24, boxes: 2, pieces: 0 },
      ],
      more,
    );
    expect(await s.codes()).toEqual([]);
    for (const step of road.split(",")) await steps[step](s, o);
    return s.codes();
  };

  it.each([
    "return2",
    "return2,invoicePrice",
    "orderPageQty",
    "orderPagePrice",
    "packChange",
    "packChange,invoicePrice",
    "cutKept,return2",
    "cutKept,orderPagePrice",
    "cutCameBack",
    "invoiceRaise,charge",
    "voidCameBack",
    "voidKept",
  ])(
    "switch on, silent: %s",
    async (road) => {
      expect(await walk(road, true)).toEqual([]);
    },
    120_000,
  );

  // with the switch off an invoice that comes from an order refuses an edit of its lines, so these are the roads there are
  it.each(["return2", "orderPageQty", "orderPagePrice", "packChange"])(
    "switch off, silent: %s",
    async (road) => {
      expect(await walk(road, false)).toEqual([]);
    },
    120_000,
  );

  it.each([true, false])(
    "a discount, a fee, two lines of one product, not delivered yet, then cancelled: silent (switch %s)",
    async (switchOn) => {
      const s = await shop(switchOn);
      const items = [
        { productId: s.A, qty: 6 },
        { productId: s.A, qty: 1 },
        { productId: s.B, qty: 2 }, // two boxes on a line that keeps no pack size of its own
      ];
      await s.sell(items, { deliveredNow: true, discountAmount: 3.33, shippingFee: 5 });
      const o = await s.sell(items, { deliveredNow: false });
      expect(await s.codes()).toEqual([]);
      await steps.cancelOrder(s, o);
      expect(await s.codes()).toEqual([]);
    },
    120_000,
  );

  it("a line that keeps no pack size of its own: a pack changed later is silent, goods that never left are not", async () => {
    const s = await shop();
    const o = await s.sell([{ productId: s.B, qty: 2 }]);
    await steps.packChange(s, o);
    expect(await s.codes()).toEqual([]);
    await s.p.stockMovement.deleteMany({ where: { reference: `ORDER:${o}` } });
    await s.p.product.update({ where: { id: s.B }, data: { currentStock: 10000 } });
    expect(await s.codes()).toEqual([`PIECES_OUT ${o}`]);
  });

  it("two invoices for one order with a returned-check fee are compared as a whole; billed in part is not asked", async () => {
    const s = await shop();
    const o = await s.sell([{ productId: s.A, qty: 4 }]);
    const i = await s.inv(o);
    const { orderItemId } = i.items[0];
    await s.p.invoiceItem.update({ where: { id: i.items[0].id }, data: { qty: 2, subtotal: 20 } });
    await s.p.invoice.update({ where: { id: i.id }, data: { subtotal: 20, total: 21.6 } });
    const totals = async () => (await s.codes()).filter((c) => c.startsWith("TOTALS_DIFF"));
    expect(await totals()).toEqual([]); // 2 of 4 billed
    const { tenantId } = s;
    const second = await s.p.invoice.create({
      data: {
        tenantId,
        customerId: s.customerId,
        orderId: o,
        invoiceNumber: `INV-${RUN}-${++seq}`,
        subtotal: 50,
        total: 51.61, // a cent of rounding on top of 21.60 and the 30.00 fee
        items: {
          create: [
            {
              tenantId,
              orderItemId,
              productId: s.A,
              description: "A",
              qty: 2,
              unitPrice: 10,
              subtotal: 20,
            },
            {
              tenantId,
              description: "Fee",
              qty: 1,
              unitPrice: 30,
              subtotal: 30,
              systemKind: "NSF_FEE",
            },
          ],
        },
      },
    });
    expect(await s.codes()).toEqual([]);
    await s.p.invoice.update({ where: { id: second.id }, data: { total: 51.7 } });
    expect(await totals()).toEqual([`TOTALS_DIFF ${o}`]);
  });

  it("two orders merged into one, and a recipe line, are silent", async () => {
    const s = await shop();
    const pending = (qty: number) =>
      s.inT(() =>
        h.orders.create(
          { customerId: s.customerId, items: [{ productId: s.A, qty }] },
          s.principal,
          {
            skipAutoMerge: true,
          },
        ),
      );
    await pending(3);
    await pending(4);
    await s.p.order.updateMany({ where: { tenantId: s.tenantId }, data: { skipAutoMerge: false } });
    await s.inT(() => h.orders.mergeAllPendingForCustomer(s.customerId, {}));
    expect(await s.p.order.count({ where: { tenantId: s.tenantId } })).toBe(1);
    expect(await s.codes()).toEqual([]);
    const o = await s.sell([{ productId: s.A, qty: 4 }]);
    await s.p.orderItem.updateMany({ where: { orderId: o }, data: { compositionMode: "FIXED" } });
    await s.p.stockMovement.updateMany({
      where: { reference: `ORDER:${o}` },
      data: { type: "ADJUSTMENT" }, // its goods left through its components, not as this product's sale
    });
    expect(await s.codes()).toEqual([]);
  }, 120_000);

  it("one business never sees another's findings", async () => {
    const [a, b] = [await shop(), await shop()];
    await a.p.product.update({ where: { id: a.A }, data: { currentStock: 1 } });
    expect(await a.codes()).toEqual([`STOCK_DRIFT ${a.A}`]);
    expect(await b.codes()).toEqual([]);
  });
});
