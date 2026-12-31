/** W-3150: the discount and the shipping typed on a sale's invoice, real Postgres. The order is restated by its own re-total. */
// The cutover instant is mocked so both discount modes run whatever the real constant is.
let mockPreTaxFrom: Date | null = new Date(0);
jest.mock("@routeflow/pricing", () => ({
  ...jest.requireActual("@routeflow/pricing"),
  get DISCOUNT_PRE_TAX_FROM() {
    return mockPreTaxFrom;
  },
}));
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
import { roundMoney } from "@routeflow/pricing";
import { describeDb } from "../../common/testing/db-spec";
import {
  lineDiscountWorlds,
  type Line,
  type Opt,
  type State,
  type World,
} from "../../../test/line-discount-worlds";

const T = 90_000;
/** 60.00 + 40.00 of goods. */
const LINES: Line[] = [
  { qty: 10, price: 6, less: 0 },
  { qty: 5, price: 8, less: 0 },
];
const n = (v: unknown) => Number(v ?? 0);

describeDb("W-3150: discount and shipping on a sale's invoice, real Postgres", () => {
  let all: Awaited<ReturnType<typeof lineDiscountWorlds>>;
  beforeAll(async () => {
    all = await lineDiscountWorlds();
  }, T);
  beforeEach(() => {
    mockPreTaxFrom = new Date(0);
  });
  afterAll(async () => all?.close(), T);

  const at = (state: State, o: Opt = {}) => all.world(state, { lines: LINES, ...o });
  /** Every live invoice and the order: total, discount, shipping, tax; the credit made, and stock still off the shelf. */
  const seen = async (w: World) => {
    const where = { tenantId: w.tenantId };
    const invoices = await w.p.invoice.findMany({
      where: { ...where, status: { not: "VOID" } },
      orderBy: { createdAt: "asc" },
      include: { payments: true },
    });
    const o = await w.order();
    const credits = await w.p.advancePayment.findMany({ where });
    const stock = await w.p.stockMovement.count({ where });
    return {
      invoices: invoices.map((i: any) =>
        [i.total, i.discount, i.shippingFee, i.taxAmount].map(n).join(" / "),
      ),
      order: [o.total, o.discountAmount, o.shippingFee, o.tax].map(n).join(" / "),
      credit: roundMoney(credits.reduce((s: number, c: any) => s + n(c.amount), 0)),
      stock,
    };
  };
  const refusal = (p: Promise<unknown>) =>
    p.then(
      () => "saved",
      (e: any) => `${e.status} ${e.response?.code}`,
    );
  /** The Review step's answer. */
  const asked = async (w: World, header: object, change = {}) => {
    const [dto, { id }] = [(await w.body(change, header)) as any, await w.inv()];
    const ask = () => all.h.invoicesService.previewEdit(id, dto, w.users.TENANT_ADMIN);
    return (await w.run(ask)).saleEdit.byAnswer.KEPT;
  };
  /** The preview says what the save writes, and a second plain save changes nothing. */
  const saves = async (w: World, change: any, header: any) => {
    const { after } = await w.preview(change, header);
    await w.save(change, header);
    const now = await seen(w);
    expect(n((await w.inv()).total)).toBe(after);
    await w.save();
    expect(await seen(w)).toEqual(now);
    return now;
  };

  it(
    "100.00 sent, 10.00 off typed on the invoice: invoice and order 90.00",
    async () => {
      const w = await at("SENT");
      const { stock } = await seen(w);
      expect(await saves(w, {}, { discount: 10 })).toEqual({
        invoices: ["90 / 10 / 0 / 0"],
        order: "90 / 10 / 0 / 0",
        credit: 0,
        stock,
      });
      expect((await w.order()).status).toBe("DELIVERED");
      const [row] = await w.p.auditLog.findMany({
        where: { entityId: (await w.inv()).id, action: "invoice.revised" },
        orderBy: { createdAt: "desc" },
      });
      expect(row.meta).toMatchObject({ before: { discount: 0 }, after: { discount: 10 } });
    },
    T,
  );

  it(
    "paid in full: 10.00 off leaves 10.00 credit, which the preview says",
    async () => {
      const w = await at("SENT", { paid: [100] });
      const inv = await w.inv();
      await w.p.invoice.update({ where: { id: inv.id }, data: { status: "PAID" } });
      const said = { totalAfter: 90, creditCreated: 10 };
      expect(await asked(w, { discount: 10 })).toMatchObject(said);
      await w.save({}, { discount: 10 });
      expect(await seen(w)).toMatchObject({
        invoices: ["90 / 10 / 0 / 0"],
        order: "90 / 10 / 0 / 0",
        credit: 10,
      });
      expect((await w.inv()).status).toBe("PAID");
    },
    T,
  );

  /** [what, state, options, saved before, lines changed, typed, the one invoice and the order after] */
  type Row = [string, State, Opt, object | null, object, object, string];
  const A12 = { A: { qty: 12 } };
  const rows: Row[] = (["SENT", "UNDELIVERED"] as State[]).flatMap((s): Row[] => [
    ["discount down", s, { off: 10 }, null, {}, { discount: 4 }, "96 / 4 / 0 / 0"],
    ["discount to 0", s, { off: 10 }, null, {}, { discount: 0 }, "100 / 0 / 0 / 0"],
    ["shipping up", s, {}, null, {}, { shippingFee: 12.5 }, "112.5 / 0 / 12.5 / 0"],
    ["shipping to 0", s, {}, { shippingFee: 12 }, {}, { shippingFee: 0 }, "100 / 0 / 0 / 0"],
    ["both", s, { off: 10 }, null, {}, { discount: 5, shippingFee: 7 }, "102 / 5 / 7 / 0"],
    ["both and a line", s, {}, null, A12, { discount: 10, shippingFee: 5 }, "107 / 10 / 5 / 0"],
    ["10 % tax", s, { taxRate: "10" }, null, {}, { discount: 10 }, "99 / 10 / 0 / 9"],
    ["part paid", s, { paid: [40] }, null, {}, { discount: 10 }, "90 / 10 / 0 / 0"],
  ]);
  it.each(rows)(
    "%s (%s)",
    async (_what, state, o, first, change, typed, want) => {
      const w = await at(state, o);
      if (first) await w.save({}, first);
      const now = await saves(w, change, typed);
      expect([now.invoices, now.order, now.credit]).toEqual([[want], want, 0]);
    },
    T,
  );

  it(
    "10 % tax before the cutover: the discount leaves the tax alone",
    async () => {
      mockPreTaxFrom = null;
      const w = await at("SENT", { taxRate: "10" });
      const now = await saves(w, {}, { discount: 10 });
      expect([now.invoices, now.order]).toEqual([["100 / 10 / 0 / 10"], "100 / 10 / 0 / 10"]);
    },
    T,
  );

  it.each([
    ["before", new Date(0), "101 / 10 / 0 / 11", "101 / 10 / 0 / 9"],
    ["after", null, "102 / 10 / 0 / 12", "102 / 10 / 0 / 10"], // an invoice's tax has the levy of 2.00 in it
  ])(
    "two taxes, discount %s tax: the same money as an order that had the discount from the start",
    async (_when, from, invoice, order) => {
      mockPreTaxFrom = from;
      const levied = async (off: number) => {
        const w = await at("UNDELIVERED", { taxRate: "10", off });
        const own = { tenantId: w.tenantId };
        const { id } = await w.p.trackedCategory.create({ data: { ...own, name: "Levy" } });
        const productId = w.products[1].id;
        const tracked = { trackedCategoryId: id };
        await w.p.product.update({ where: { id: productId }, data: tracked });
        const levy = { categoryTaxType: "PERCENT_OF_SALE", categoryTaxRate: 0.05 };
        const line = { ...tracked, ...levy, categoryTaxAmount: 2, categoryPriceIncludesTax: false };
        await w.p.orderItem.updateMany({ where: { ...own, productId }, data: line });
        await w.p.order.updateMany({ where: own, data: { hasRegulated: true } });
        await w.edit({ B: { qty: 6 } });
        await w.edit({ B: { qty: 5 } });
        return w;
      };
      const start = await seen(await levied(10));
      const w = await levied(0);
      const now = await saves(w, {}, { discount: 10 });
      expect([now.invoices, now.order]).toEqual([start.invoices, start.order]);
      expect([now.invoices, now.order]).toEqual([[invoice], order]);
    },
    T,
  );

  it(
    "above the lines' total: New invoice's own refusal, nothing written, from the save and the check",
    async () => {
      const w = await at("SENT");
      const was = await seen(w);
      const typed = { discount: 100.01 };
      expect(await refusal(w.save({}, typed))).toBe("400 MONEY_INVARIANT");
      expect((await asked(w, typed)).wouldRefuse).toBe("MONEY_INVARIANT");
      expect(await seen(w)).toEqual(was);
    },
    T,
  );

  it(
    "a confirmed order stays confirmed when only its discount or shipping changes",
    async () => {
      const w = await at("UNDELIVERED");
      await w.p.order.updateMany({
        where: { tenantId: w.tenantId },
        data: { status: "CONFIRMED" },
      });
      await w.save({}, { discount: 10, shippingFee: 5 });
      expect((await w.order()).status).toBe("CONFIRMED");
      expect(await seen(w)).toMatchObject({ order: "95 / 10 / 5 / 0" });
    },
    T,
  );

  /** What a sale already carries: the discount gets the answer a price cut of the same 10.00 gets (nothing new refused). */
  type Carries = (w: World) => Promise<unknown>;
  const pay = (amount: number, status?: string) => (w: World) => w.pay(amount, status);
  const memo =
    (amount: number): Carries =>
    async (w) => {
      const { id, customerId } = await w.inv();
      const own = { tenantId: w.tenantId, customerId, invoiceId: id, amount };
      const note = { ...own, creditNoteNumber: `CM-${w.tenantId.slice(0, 8)}` };
      await w.p.creditNote.create({ data: note });
    };
  const filed: Carries = async (w) => {
    const { tenantId } = w;
    const own = { tenantId, name: "Excise", taxType: "EXCISE_PER_UNIT", rate: 0 };
    const { id: trackedCategoryId } = await w.p.trackedCategory.create({ data: own });
    const o = await w.order();
    const { id: invoiceId } = await w.inv();
    const at = { tenantId, trackedCategoryId };
    const sold = { qty: 10, unitBasisQty: 10, netSales: 60, categoryTax: 0 };
    const row = { ...at, ...sold, orderId: o.id, orderItemId: o.lineItems[0].id, invoiceId };
    const soldAt = new Date("2026-09-10T00:00:00Z");
    await w.p.regulatedSalesLedger.create({
      data: { ...row, entryType: "SALE", soldAt, periodBucket: "2026-09" },
    });
    const period = {
      periodKey: "2026-09",
      periodStart: new Date("2026-09-01T00:00:00Z"),
      periodEnd: new Date("2026-10-01T00:00:00Z"),
      generatedAt: new Date("2026-10-02T00:00:00Z"),
      lockedAt: new Date("2026-10-03T00:00:00Z"),
    };
    const report = { reportTemplate: "GENERIC", cadence: "MONTHLY", rows: [], csvKey: "k.csv" };
    await w.p.regulatedFiling.create({
      data: { ...at, ...period, ...report, status: "LOCKED", totalCategoryTax: 0 },
    });
  };
  const partDelivered: Carries = (w) =>
    w.p.order.updateMany({
      where: { tenantId: w.tenantId },
      data: { status: "PARTIALLY_DELIVERED" },
    });
  const orderFirst: Carries = async (w) => all.h.switchOn.delete(w.tenantId);
  it.each<[string, Carries, Opt]>([
    ["a check not cleared yet", pay(100, "PENDING"), {}],
    ["part paid", pay(95), {}],
    ["a month already filed", filed, {}],
    ["an order part delivered", partDelivered, {}],
    ["a business that starts with the order", orderFirst, {}],
    ["a counter sale", async () => undefined, { walkIn: true }],
  ])(
    "%s: the same answer and the same money as a price cut",
    async (_what, carries, o) => {
      const cut = async (change: object, typed: object) => {
        const w = await at("SENT", o);
        await carries(w);
        const said = await refusal(w.save(change, typed));
        const { invoices, credit } = await seen(w);
        return { said, total: invoices[0].split(" / ")[0], credit };
      };
      const byPrice = await cut({ A: { unitPrice: 5 } }, {});
      const byDiscount = await cut({}, { discount: 10 });
      expect(byDiscount).toEqual(byPrice);
    },
    T,
  );

  it.each([
    [5, "saved", "90"],
    [95, "409 ORDER_EDIT_BELOW_CREDIT", "100"],
  ])(
    "a credit memo of %s.00 on it: the total may not go below what was credited",
    async (credited, want, total) => {
      const w = await at("SENT");
      await memo(credited)(w);
      expect(await refusal(w.save({}, { discount: 10 }))).toBe(want);
      expect((await seen(w)).invoices[0].split(" / ")[0]).toBe(total);
    },
    T,
  );

  it.each([
    ["the right", "saved", "90 / 10 / 0 / 0"],
    ["no right", "409 INVOICE_EDIT_REFUSED", "100 / 0 / 0 / 0"],
  ])(
    "staff with %s",
    async (who, want, total) => {
      const w = await at("SENT");
      const { tenantId } = w;
      const user = { ...w.users.TENANT_ADMIN, role: "OPERATOR" };
      const key = "invoicing.issuedEditBy";
      const policy = { tenantId, key, scopeType: "TENANT", value: "admins-and-finance" };
      await w.p.policyValue.create({ data: { ...policy, reason: "spec" } });
      await w.p.user.update({
        where: { id: user.sub },
        data: {
          role: "OPERATOR",
          deniedPermissionGroups: who === "the right" ? [] : ["FINANCE"],
        } as any,
      });
      const dto: any = await w.body({}, { discount: 10 });
      const { id } = await w.inv();
      const said = await refusal(w.run(() => all.h.invoicesService.update(id, dto, user)));
      expect(said).toBe(want);
      expect((await seen(w)).invoices).toEqual([total]);
    },
    T,
  );

  it(
    "an invoice of part of its order: the answer a price cut gets, and the order's discount stays whole",
    async () => {
      const cut = async (change: object, typed: object) => {
        const w = await all.world("NO_BILL", { lines: [LINES[0]], off: 10 });
        await w.part(5);
        await w.p.invoice.updateMany({ where: { tenantId: w.tenantId }, data: { status: "SENT" } });
        const said = await refusal(w.save(change, typed));
        return { said, off: n((await w.order()).discountAmount) };
      };
      const byPrice = await cut({ A: { unitPrice: 5 } }, {});
      const byDiscount = await cut({}, { discount: 2 });
      expect(byDiscount).toEqual(byPrice);
    },
    T,
  );

  /** B's line on a second invoice of the same sale: 60.00 and 40.00. */
  const twoBills = async (w: World) => {
    const inv = await w.inv();
    const group = randomUUID();
    const row = inv.items.find((r: any) => w.nameOf(r) === "B");
    const { items, payments, id: _id, createdAt: _c, updatedAt: _u, ...head } = inv as any;
    (void items, payments);
    const figures = { subtotal: 40, total: 40, invoiceGroupId: group };
    const data = { ...head, ...figures, invoiceNumber: `${head.invoiceNumber}-B` };
    const other = await w.p.invoice.create({ data });
    await w.p.invoiceItem.update({ where: { id: row.id }, data: { invoiceId: other.id } });
    await w.p.invoice.update({
      where: { id: inv.id },
      data: { subtotal: 60, total: 60, invoiceGroupId: group },
    });
    return { first: inv.id as string, other: other.id as string };
  };
  const saveOn = async (w: World, id: string, header: object) => {
    const s = await w.p.invoice.findUniqueOrThrow({ where: { id } });
    const dto = { expectedUpdatedAt: s.updatedAt.toISOString(), ...header };
    return w.run(() => all.h.invoicesService.update(id, dto, w.users.TENANT_ADMIN));
  };

  it(
    "a sale on two invoices: each keeps what was typed on it, the order has their sum, also after an order-page save",
    async () => {
      const w = await at("SENT");
      const { first, other } = await twoBills(w);
      await saveOn(w, first, { discount: 10, shippingFee: 5 });
      expect(await seen(w)).toMatchObject({
        invoices: ["55 / 10 / 5 / 0", "40 / 0 / 0 / 0"],
        order: "95 / 10 / 5 / 0",
      });
      await saveOn(w, other, { discount: 4, shippingFee: 2 });
      expect(await seen(w)).toMatchObject({
        invoices: ["55 / 10 / 5 / 0", "38 / 4 / 2 / 0"],
        order: "93 / 14 / 7 / 0",
      });
      // 40.00 of goods there: more than that is refused, though the order has 100.00
      expect(await refusal(saveOn(w, other, { discount: 41 }))).toBe("400 MONEY_INVARIANT");
      await w.edit({ A: { unitPrice: 7 } });
      expect(await seen(w)).toMatchObject({
        invoices: ["65 / 10 / 5 / 0", "38 / 4 / 2 / 0"],
        order: "103 / 14 / 7 / 0",
      });
      await saveOn(w, first, { discount: 0, shippingFee: 0 });
      expect(await seen(w)).toMatchObject({
        invoices: ["70 / 0 / 0 / 0", "38 / 4 / 2 / 0"],
        order: "108 / 4 / 2 / 0",
      });
    },
    T,
  );

  it(
    "after a save on the order page the discount and the shipping stay as typed",
    async () => {
      const w = await at("SENT");
      await w.save({}, { discount: 10, shippingFee: 5 });
      await w.edit({ A: { unitPrice: 7 } });
      expect(await seen(w)).toMatchObject({
        invoices: ["105 / 10 / 5 / 0"],
        order: "105 / 10 / 5 / 0",
      });
    },
    T,
  );

  it(
    "a line with its own discount had given way to the order's: it takes it back when that goes",
    async () => {
      const w = await at("SENT", { lines: [{ qty: 10, price: 10, less: 50 }], off: 40 });
      const goods = async () => n((await w.order()).lineItems[0].subtotal);
      await w.save({ A: { unitPrice: 6 } }); // 10.00 of goods beside 40.00 off: the line gives way to 40.00
      expect(await goods()).toBe(40);
      await w.save({}, { discount: 4 });
      expect(await goods()).toBe(10);
      expect(await seen(w)).toMatchObject({ invoices: ["6 / 4 / 0 / 0"], order: "6 / 4 / 0 / 0" });
    },
    T,
  );

  it(
    "W-2913: a lower price below the order's discount goes through when the discount goes down with it",
    async () => {
      const w = await at("SENT", { lines: [LINES[0]], off: 50 });
      expect(await refusal(w.save({ A: { unitPrice: 4 } }))).toBe("400 MONEY_INVARIANT");
      const now = await saves(w, { A: { unitPrice: 4 } }, { discount: 30 });
      expect([now.invoices, now.order]).toEqual([["10 / 30 / 0 / 0"], "10 / 30 / 0 / 0"]);
    },
    T,
  );
});
