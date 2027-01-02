/**
 * W-3300 (decision 2026-12-28), real Postgres: the nightly questions against sales made, edited, returned, voided and merged
 * by the real services. A planted fault is named, and `findAllOutOfStepOrders` as the job called it before stays silent on it.
 * Every road a person can take stays silent, with the invoice-led switch on and off. The stock question answers the
 * same ids as the script query it comes from, and so do the four money questions. Runs only under `npm run local:test:db`.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));
import { spawnSync } from "child_process";
import { Logger } from "@nestjs/common";
import { randomUUID } from "crypto";
import { readFileSync } from "fs";
import path from "path";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { IdempotencyService } from "../common/idempotency.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { CustomersService } from "../customers/customers.service";
import { NumberingService } from "../import/numbering.service";
import { recordRefund } from "../refunds/refund-writer";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { ReturnsService } from "../returns/returns.service";
import { buildInvoiceLedHarness } from "./correction/testing/invoice-led-db-harness";
import { InvoiceSaleVoider } from "./correction/void-sale";
import { statusFromPayments } from "./invoice-status";
import { nightlyFindings } from "./nightly-checks";
import { findAllOutOfStepOrders } from "./out-of-step-finder";
import { markOverdueForTenant } from "./overdue-sweep.service";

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
    const save = async (
      orderId: string,
      change: object,
      answer?: string,
      extra: object[] = [],
      drop?: string,
    ) => {
      const i = await inv(orderId);
      const a = i.items.find((x: any) => x.productId === A);
      const kept = i.items.filter((x: any) => !drop || x.productId !== drop);
      const items = kept.map((x: any) => ({
        id: x.id,
        ...(x.productId ? { productId: x.productId } : {}),
        description: x.description,
        qty: Number(x.qty),
        unitPrice: Number(x.unitPrice),
        taxRate: Number(x.taxRate ?? 0),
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
    /** Counted by the job, never an alarm. */
    const quiet = ["DELIVERED_NOT_BILLED", "PIECES_OVER", "TAX_DIFF"];
    const all = () => inT(() => nightlyFindings(h.prisma.forTenant(), tenantId));
    const ask = async (counted: boolean) =>
      (await all())
        .filter((f) => f.code !== "PARTIAL_OPEN" && quiet.includes(f.code) === counted) // the job doesn't read that one
        .map((f) => `${f.code} ${f.id}`)
        .sort();
    const codes = () => ask(false);
    const counts = () => ask(true);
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
      codes,
      counts,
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
    await s.p.invoice.update({
      where: { id: i.id },
      data: { subtotal: 36, taxAmount: 2.88, total: 38.88 },
    });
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
      const { id, qty } = await line(s, o);
      const items = [{ id, qty: Number(qty), unitPrice: 7 }]; // a price without a quantity is dropped with the switch off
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
    // the draft that a delivery leaves open for review
    deliver: async (s, o) => {
      await s.inT(() => h.orders.changeStatus(o, { status: "CONFIRMED" }, s.principal));
      await s.inT(() => h.orders.changeStatus(o, { status: "DELIVERED" }, s.principal));
    },
    reopen: (s, o) =>
      s.inT(() => h.orders.changeStatus(o, { status: "CONFIRMED", reason: "again" }, s.principal)),
    asIs: (s, o) => s.save(o, {}),
    fee: (s, o) =>
      s.save(o, {}, undefined, [
        { description: "Delivery fee", qty: 1, unitPrice: 10, taxRate: 0.08 },
      ]),
    feeNoTax: (s, o) =>
      s.save(o, {}, undefined, [
        { description: "Delivery fee", qty: 1, unitPrice: 10, taxRate: 0 },
      ]),
    discount: (s, o) => header(s, o, { discount: 5 }),
    shipping: (s, o) => header(s, o, { shippingFee: 7 }),
    lineTaxOff: (s, o) => s.save(o, { taxRate: 0 }),
    lineOff: (s, o) => s.save(o, {}, undefined, [], s.B),
    addProduct: async (s, o) => {
      const productId = await s.product("C");
      await s.save(o, {}, undefined, [{ productId, description: "C", qty: 3, unitPrice: 4 }]);
    },
    send: async (s, o) => {
      const { id } = await s.inv(o);
      await s.inT(() => h.invoicesService.send(id));
    },
    // a route stop closed with 4 of the 6 A handed over, as backsync-stock-parity.db.spec.ts pins the state it leaves
    short: (s, o) => closeStop(s, o, "DELIVERED", 4, 24),
    partly: (s, o) => closeStop(s, o, "PARTIALLY_DELIVERED", 4, 24),
    lineRefused: (s, o) => closeStop(s, o, "DELIVERED", 6, 0),
    refused: (s, o) => closeStop(s, o, "REFUSED", 0, 0),
  };
  const header = async (s: Shop, o: string, more: object) => {
    const i = await s.inv(o);
    const dto = { ...more, expectedUpdatedAt: i.updatedAt.toISOString() };
    await s.inT(() => h.invoicesService.update(i.id, dto as any, s.principal));
  };
  const closeStop = async (s: Shop, o: string, status: string, a: number, b: number) => {
    const { p, tenantId, customerId } = s;
    const route = await p.route.create({ data: { name: s.slug, tenantId } });
    const run = await p.routeRun.create({
      data: { routeId: route.id, status: "COMPLETED", scheduledDate: new Date(), tenantId },
    });
    const at = { customerId, stopNumber: 1, tenantId };
    const stop = await p.routeStop.create({ data: { routeId: route.id, ...at } });
    const runStop = await p.routeRunStop.create({
      data: { routeRunId: run.id, routeStopId: stop.id, status: "COMPLETED", ...at },
    });
    await p.order.update({ where: { id: o }, data: { status, routeRunStopId: runStop.id } });
    const i = await s.inv(o);
    let subtotal = 0;
    for (const x of i.items) {
      const out = x.productId === s.A ? a : b;
      const full = Number(x.qty);
      const share = (out / full) * Number(x.subtotal);
      subtotal += share;
      await p.orderItem.update({
        where: { id: x.orderItemId },
        data: {
          deliveredQty: out,
          invoicedQty: out,
          status: out === full ? "DELIVERED" : "PARTIAL",
        },
      });
      await p.deliveryMutation.create({
        data: {
          tenantId,
          orderId: o,
          orderItemId: x.orderItemId,
          productId: x.productId,
          type: out === 0 ? "REFUSED" : out === full ? "DELIVERED" : "PARTIAL",
          quantityDelivered: out,
        },
      });
      if (out === 0 && status === "DELIVERED") await p.invoiceItem.delete({ where: { id: x.id } });
      else if (out !== full)
        await p.invoiceItem.update({ where: { id: x.id }, data: { qty: out, subtotal: share } });
    }
    const taxAmount = Math.round(subtotal * 8) / 100;
    await p.invoice.update({
      where: { id: i.id },
      data: { subtotal, taxAmount, total: subtotal + taxAmount },
    });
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
    return { s, o, codes: await s.codes() };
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
      expect((await walk(road, true)).codes).toEqual([]);
    },
    120_000,
  );

  // a sent invoice that comes from an order refuses an edit of its lines while the switch is off; its draft doesn't (below)
  it.each(["return2", "orderPageQty", "orderPagePrice", "packChange"])(
    "switch off, silent: %s",
    async (road) => {
      expect((await walk(road, false)).codes).toEqual([]);
    },
    120_000,
  );

  const draftRoads = [
    "asIs",
    "invoicePrice",
    "invoiceRaise",
    "addProduct",
    "lineOff",
    "fee",
    "feeNoTax",
    "discount",
    "shipping",
    "lineTaxOff",
    "fee,discount,shipping",
    "fee,invoicePrice,return2",
    "fee,orderPagePrice",
    "invoicePrice,send",
    "fee,send,return2",
    "invoiceRaise,reopen",
  ];
  it.each(draftRoads.flatMap((road) => [true, false].map((on) => [on, road] as const)))(
    "the draft after delivery, switch %s, silent: %s",
    async (switchOn, road) => {
      expect((await walk(`deliver,${road}`, switchOn, { deliveredNow: false })).codes).toEqual([]);
    },
    120_000,
  );

  const shortRoads = [
    ["short,asIs", true],
    ["short,return2,asIs", true],
    ["short,asIs,return2", true],
    ["short,invoicePrice,return2", true],
    ["short,fee,return2", true],
    ["short,discount,return2", true],
    ["partly,asIs", false], // a part delivery still open gives the cut back to stock
    ["lineRefused,asIs", true],
    ["refused,asIs", true],
    ["short", false],
    ["refused", false],
  ] as const;
  it.each(
    shortRoads.flatMap(([road, more]) => [true, false].map((on) => [on, road, more] as const)),
  )(
    "a stop closed short or refused, switch %s: %s is no alarm; more pieces out than the lines say is counted: %s",
    async (switchOn, road, more) => {
      const { s, o, codes } = await walk(road, switchOn, { deliveredNow: false });
      expect(codes).toEqual([]);
      expect(await s.counts()).toEqual(more ? [`PIECES_OVER ${o}`] : []);
      // goods the lines say left, and that no row took out of stock, still ring
      await s.p.stockMovement.deleteMany({ where: { type: "SALE", reference: `ORDER:${o}` } });
      const rings = (await s.codes()).includes(`PIECES_OUT ${o}`);
      expect(rings).toBe(road !== "refused,asIs"); // its lines say nothing left
    },
    120_000,
  );

  it("before any delivery more pieces out than the lines say is an alarm; so is a kept cut whose sale is voided", async () => {
    const s = await shop();
    const o = await s.sell([{ productId: s.A, qty: 4 }], { deliveredNow: false });
    const row = await s.p.stockMovement.findFirst({ where: { reference: `ORDER:${o}` } });
    await s.p.stockMovement.update({ where: { id: row.id }, data: { quantity: -5 } });
    await s.p.product.update({ where: { id: s.A }, data: { currentStock: 9995 } });
    expect(await s.codes()).toEqual([`PIECES_OUT ${o}`]);
    const { codes, o: voided } = await walk("cutKept,voidCameBack", true);
    expect(codes).toEqual([`PIECES_OUT ${voided}`]); // the decision's last row
  }, 120_000);

  it.each(["fee", "feeNoTax"])(
    "a real difference beside a typed line still rings: %s",
    async (fee) => {
      const { s, o, codes } = await walk(`deliver,${fee}`, false, { deliveredNow: false });
      expect(codes).toEqual([]);
      await s.p.order.update({
        where: { id: o },
        data: { subtotal: { increment: 4 }, total: { increment: 4 } },
      });
      expect(await s.codes()).toEqual([`TOTALS_DIFF ${o}`]);
    },
    120_000,
  );

  it.each([true, false])(
    "a discount typed on the draft and lost by a later price on the order page is a real difference, switch %s",
    async (switchOn) => {
      const road = "deliver,discount,orderPagePrice";
      const { o, codes } = await walk(road, switchOn, { deliveredNow: false });
      expect(codes).toEqual([`TOTALS_DIFF ${o}`]); // order 97.20, invoice 92.20
    },
    120_000,
  );

  it("a tax rate changed on the draft alone is counted: the order keeps its own rate", async () => {
    const { s, o } = await walk("deliver,lineTaxOff", false, { deliveredNow: false });
    expect(await s.counts()).toEqual([`TAX_DIFF ${o}`]);
  }, 120_000);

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
    await s.p.invoice.update({
      where: { id: i.id },
      data: { subtotal: 20, taxAmount: 1.6, total: 21.6 },
    });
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
        taxAmount: 1.6,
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

  it('W-3345: a line\'s own pieces that an older server left behind the stock rows are named; a "Boxes" answer is silent', async () => {
    const s = await shop();
    const o = await s.sell([{ productId: s.A, qty: 10 }]);
    const line = await s.p.orderItem.findFirst({ where: { orderId: o } });
    expect([Number(line.outPieces), await s.codes()]).toEqual([10, []]);
    const set = (outPieces: number | null) =>
      s.p.orderItem.update({ where: { id: line.id }, data: { outPieces } });
    await set(11);
    expect(await s.codes()).toEqual([`LINE_STOCK ${o}`]);
    await set(null); // emptied by the rule: not known, so not asked
    expect(await s.codes()).toEqual([]);
    // sold as 10 singles, then "Boxes" 12: the line brought up to date, the rows as they were written
    await set(120);
    await s.p.orderItem.update({ where: { id: line.id }, data: { packAtSale: 12 } });
    await s.p.auditLog.create({
      data: {
        tenantId: s.tenantId,
        entityType: "Product",
        entityId: s.A,
        action: "product.pack_introduced",
        meta: { reading: "box", to: 12 },
      },
    });
    const named = async () => (await s.codes()).filter((c) => c.startsWith("LINE_STOCK"));
    expect(await named()).toEqual([]);
    // no size on the line: the answer never reached it, though line and rows both say 10 as stored
    await s.p.orderItem.update({
      where: { id: line.id },
      data: { outPieces: 10, packAtSale: null },
    });
    expect(await named()).toEqual([`LINE_STOCK ${o}`]);
  }, 120_000);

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

  /** The four money questions as scripts/data-integrity-report.mjs asks them: the ids it names, by its own names. */
  const script = (s: Shop) => {
    const res = spawnSync(
      "node",
      [path.join(ROOT, "scripts", "data-integrity-report.mjs"), "--tenant", s.slug, "--verbose"],
      {
        env: { ...process.env, DATABASE_URL: requireLocalDatabaseUrl() },
        encoding: "utf8",
        timeout: 120_000,
      },
    );
    expect([0, 1]).toContain(res.status); // 1: critical rows found; 2: it did not run
    const blocks = (res.stdout.split("--- VERBOSE")[1] ?? "").split(/\n(?=\[\w+\] )/);
    return (id: string) =>
      [
        "invoice-paid-with-balance",
        "invoice-unpaid-with-payments",
        "creditnote-used-drift",
        "advance-balance-drift",
      ].filter((name) => blocks.find((b) => b.includes(`] ${name} (`))?.includes(id));
  };

  it("the four money questions name the planted record, as the integrity script does, and no clean one", async () => {
    const s = await shop();
    const { p, tenantId, customerId } = s;
    const sent = async (status: string, amount: number, more = {}) => {
      const { id } = await s.inv(await s.sell([{ productId: s.A, qty: 4 }]));
      await p.invoice.update({ where: { id }, data: { status } });
      const row = { tenantId, invoiceId: id, amount, method: "CASH", status: "PAID", ...more };
      await p.invoicePayment.create({ data: row });
      return id as string;
    };
    const wallet = { tenantId, customerId, amount: 20 };
    const memo = async (amountUsed: number): Promise<string> =>
      (
        await p.creditNote.create({
          data: { ...wallet, creditNoteNumber: `CM-${RUN}-${++seq}`, amountUsed },
        })
      ).id;
    const advance = async (balance: number, reference?: string): Promise<string> =>
      (
        await p.advancePayment.create({
          data: { ...wallet, balance, method: "CASH", ...(reference ? { reference } : {}) },
        })
      ).id;
    const paidShort = await sent("PAID", 10);
    const unpaid = await sent("SENT", 5);
    const badMemo = await memo(5);
    const badAdvance = await advance(15);
    const marked = await advance(15, "typed:REVERSED"); // a mark on money still there hides nothing
    const goodMemo = await memo(5);
    const goodAdvance = await advance(15);
    const overpaid = statusFromPayments(50, 43.2, null, "SENT", null, "NOT_PAID");
    expect(overpaid).toBe("SENT"); // on purpose: nothing is owed
    const clean = [
      await sent("PAID", 43.2),
      await sent(overpaid, 50),
      await sent("PARTIAL", 5, { method: "CREDIT_NOTE", creditNoteId: goodMemo }),
      await sent("PARTIAL", 5, { method: "ADVANCE", advancePaymentId: goodAdvance }),
      goodMemo,
      goodAdvance,
    ];
    expect(await s.before()).toEqual([]);
    expect(await s.codes()).toEqual(
      [
        `ADVANCE_BALANCE ${badAdvance}`,
        `ADVANCE_BALANCE ${marked}`,
        `CREDIT_USE ${badMemo}`,
        `PAID_WITH_BALANCE ${paidShort}`,
        `UNPAID_WITH_PAYMENTS ${unpaid}`,
      ].sort(),
    );
    const named = script(s);
    expect(named(paidShort)).toEqual(["invoice-paid-with-balance"]);
    expect(named(unpaid)).toEqual(["invoice-unpaid-with-payments"]);
    expect(named(badMemo)).toEqual(["creditnote-used-drift"]);
    expect(named(badAdvance)).toEqual(["advance-balance-drift"]);
    expect(named(marked)).toEqual(["advance-balance-drift"]);
    expect(clean.flatMap(named)).toEqual([]);
  }, 180_000);

  /** The money steps a person can take, by the real services, on two sent invoices of 43.20. */
  const money = async (road: string) => {
    const s = await shop();
    const { p, tenantId, customerId, principal, inT } = s;
    const memos = new CreditNotesService(
      h.prisma,
      h.module.get(RouteFlowGateway),
      h.module.get(RegulatedLedgerService),
      h.module.get(CommissionEngineService),
      h.module.get(NumberingService),
    );
    const commissions = h.module.get(CommissionEngineService);
    const wallet = Object.assign(Object.create(CustomersService.prototype), {
      prisma: h.prisma,
      commissionEngine: commissions,
      logger: new Logger("w3300"),
    }) as CustomersService;
    const o = await s.sell([{ productId: s.A, qty: 4 }]);
    const o2 = await s.sell([{ productId: s.A, qty: 4 }]);
    const [one, two]: string[] = [(await s.inv(o)).id, (await s.inv(o2)).id];
    if (!road.startsWith("draft")) await steps.send(s, o);
    await steps.send(s, o2);
    const where = { tenantId };
    const pay = (amount: number, method = "CASH") =>
      inT(() =>
        h.invoicesService.recordStandalonePayment(
          {
            customerId,
            totalAmount: amount,
            method,
            status: "PAID",
            ...(method === "CHECK" ? { checkNumber: `7${++seq}` } : {}),
            allocations: [{ invoiceId: one, amount: Math.min(amount, 43.2), seenBalance: 43.2 }],
            scopeInvoiceIds: [one],
          } as any,
          {
            by: TEST_RECORDER,
            source: "STAFF_ALLOCATION",
            allocationCheck: "SEEN_MATCHES",
            handSplit: { principal },
          },
        ),
      );
    const payment = (more: object) => p.invoicePayment.findFirst({ where: { ...where, ...more } });
    const advance = () => p.advancePayment.findFirst({ where });
    const memo = () => p.creditNote.findFirst({ where });
    const undo = async (more: object) => {
      const { id, invoiceId } = await payment(more);
      await inT(() => h.invoicesService.voidPayment(invoiceId, id, principal));
    };
    const refund = async (sourceKind: "ADVANCE" | "CREDIT_NOTE", threshold: number) => {
      const sourceId = (await (sourceKind === "ADVANCE" ? advance() : memo())).id;
      await inT(() =>
        recordRefund(h.prisma, {
          tenantId,
          customerId,
          sourceKind,
          sourceId,
          amount: 3,
          tender: "CASH",
          reason: "asked for it",
          registerKey: null,
          idempotencyKey: randomUUID(),
          requestedById: principal.sub,
          threshold,
          selfApprove: false,
        }),
      );
    };
    const acts: Record<string, () => Promise<unknown>> = {
      draft: async () => undefined, // the first invoice isn't sent yet
      send: () => steps.send(s, o),
      cheaper: () => s.save(o, { unitPrice: 8 }),
      orderCheaper: () => steps.orderPagePrice(s, o),
      part: () => pay(20),
      full: () => pay(43.2),
      over: () => pay(60),
      overCheck: () => pay(60, "CHECK"),
      cut: () => s.save(o, { qty: 3 }, "CAME_BACK"),
      raise: () => s.save(o, { qty: 8 }),
      undoCash: () => undo({ method: "CASH" }),
      bounce: async () => {
        const { id } = await payment({ method: "CHECK" });
        await inT(() =>
          h.invoicesService.setCheckStatus(
            one,
            id,
            { status: "BOUNCED", nsfFeeAmount: 25 } as any,
            principal,
          ),
        );
      },
      useAdvance: async () => {
        const { id } = await advance();
        await inT(() =>
          wallet.applyAdvancePaymentToInvoice(id, { invoiceId: two }, customerId, TEST_RECORDER),
        );
      },
      undoAdvance: () => undo({ method: "ADVANCE" }),
      refundAdvance: () => refund("ADVANCE", 100),
      askRefund: () => refund("ADVANCE", 0),
      memo: () =>
        inT(() => memos.create({ customerId, amount: 10, reason: "goodwill" }, {} as any)),
      useMemo: async () => {
        const { id } = await memo();
        await inT(() => memos.applyToInvoice(id, two, TEST_RECORDER, 6));
      },
      takeMemoBack: async () => {
        const { id } = await memo();
        await inT(() => memos.unapplyFromInvoice(id, two, principal.sub));
      },
      refundMemo: () => refund("CREDIT_NOTE", 100),
      voidMemo: async () => {
        const { id } = await memo();
        await inT(() => memos.voidWithReversal(id, principal.sub, "x"));
      },
      voidTwo: () =>
        inT(() => h.invoicesService.voidInvoice(two, principal, { reason: "x" } as any)),
      sweep: async () => {
        await p.invoice.updateMany({ where, data: { dueDate: new Date("2026-01-01") } });
        await inT(() => markOverdueForTenant(h.prisma, tenantId, new Date()));
      },
    };
    expect(await s.codes()).toEqual([]);
    const invoices = h.invoicesService as any;
    const standIn = invoices.creditNotes;
    invoices.creditNotes = memos; // the real one, for these steps only
    try {
      for (const act of road.split(",")) await acts[act]();
    } finally {
      invoices.creditNotes = standIn;
    }
    const status = async (id: string) => (await p.invoice.findUnique({ where: { id } })).status;
    const asked = ["PAID_WITH_BALANCE", "UNPAID_WITH_PAYMENTS", "CREDIT_USE", "ADVANCE_BALANCE"];
    const rung = (await s.codes()).filter((c) => asked.includes(c.split(" ")[0]));
    return { s, rung, statuses: [await status(one), await status(two)], advance: await advance() };
  };

  // each step ends in a state the four questions read: [road, the first invoice's status, the second's]
  it.each([
    ["part", "PARTIAL", "SENT"],
    ["part,sweep", "PARTIAL", "OVERDUE"],
    ["full", "PAID", "SENT"],
    ["full,undoCash", "SENT", "SENT"],
    ["over", "PAID", "SENT"],
    ["over,useAdvance", "PAID", "PARTIAL"],
    ["over,useAdvance,undoAdvance", "PAID", "SENT"],
    ["over,refundAdvance", "PAID", "SENT"],
    ["over,askRefund", "PAID", "SENT"],
    ["full,raise", "PARTIAL", "SENT"],
    ["full,cut", "PAID", "SENT"], // what is over is kept as credit
    ["draft,full,cheaper,send", "PAID", "SENT"],
    ["draft,full,orderCheaper,send", "PAID", "SENT"],
    ["memo", "SENT", "SENT"],
    ["memo,useMemo", "SENT", "PARTIAL"],
    ["memo,useMemo,takeMemoBack", "SENT", "SENT"],
    ["memo,useMemo,refundMemo", "SENT", "PARTIAL"],
    ["memo,useMemo,voidMemo", "SENT", "SENT"],
    ["memo,useMemo,voidTwo", "SENT", "VOID"],
  ])(
    "money taken the ordinary way is silent: %s",
    async (road, first, second) => {
      const { rung, statuses } = await money(road);
      expect([rung, statuses]).toEqual([[], [first, second]]);
    },
    120_000,
  );

  it.each(["overCheck,bounce", "overCheck,useAdvance,bounce"])(
    "a returned check whose kept credit was reversed is silent: %s",
    async (road) => {
      const w = await money(road);
      expect(w.rung).toEqual([]);
      expect([Number(w.advance.amount) > 0, Number(w.advance.balance)]).toEqual([true, 0]);
      expect(w.advance.reference).toMatch(/:REVERSED$/);
      expect(script(w.s)(w.advance.id)).toEqual([]);
    },
    180_000,
  );
});
