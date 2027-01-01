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
import { prismaQueryable, waitUntilBlocked } from "../../common/testing/blocked-wait";
import { describeDb } from "../../common/testing/db-spec";
import { latestEditRevisionNumber } from "../../orders/order-revisions";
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

  /** Each line on an invoice of its own, by its category, all of the same sale; their ids. */
  const split = async (w: World, rate = 0) => {
    const {
      items,
      payments: _p,
      id: _id,
      createdAt: _c,
      updatedAt: _u,
      ...head
    } = (await w.inv()) as any;
    (void _p, _c, _u);
    const group = { invoiceGroupId: randomUUID() };
    const ids: string[] = [_id];
    for (const row of [...items].sort((x: any, y: any) => w.nameOf(x).localeCompare(w.nameOf(y)))) {
      const [subtotal, taxAmount] = [n(row.subtotal), roundMoney(n(row.subtotal) * rate)];
      const figures = { ...group, subtotal, taxAmount, total: roundMoney(subtotal + taxAmount) };
      const name = w.nameOf(row);
      if (name === "A") {
        await w.p.invoice.update({ where: { id: _id }, data: figures });
        continue;
      }
      const data = { ...head, ...figures, invoiceNumber: `${head.invoiceNumber}-${name}` };
      const { id } = await w.p.invoice.create({ data });
      const own = { tenantId: w.tenantId, name, invoiceTreatment: "SEPARATE_INVOICE" };
      const { id: trackedCategoryId } = await w.p.trackedCategory.create({ data: own as any });
      const tracked = { data: { trackedCategoryId } };
      await w.p.product.update({ where: { id: row.productId }, ...tracked });
      await w.p.orderItem.update({ where: { id: row.orderItemId }, ...tracked });
      await w.p.invoiceItem.update({
        where: { id: row.id },
        data: { invoiceId: id, trackedCategoryId },
      });
      ids.push(id);
    }
    return ids;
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
      const [first, other] = await split(w);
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

  it.each(["SENT", "UNDELIVERED"] as State[])(
    "three invoices, 2.20 and 8.20 typed on two of them (%s): the third keeps its own tax",
    async (state) => {
      const C = { qty: 10, price: 10, less: 0 };
      const w = await at(state, { lines: [...LINES, C], taxRate: "10" });
      const [first, second] = await split(w, 0.1);
      const typed = async (id: string, discount: number) => {
        const revision = await latestEditRevisionNumber(w.p as any, (await w.order()).id);
        const rows = await w.p.invoiceItem.findMany({ where: { invoiceId: id } });
        const items = rows.map((x: any) => ({
          id: x.id,
          productId: x.productId,
          description: x.description,
          ...{ qty: n(x.qty), unitPrice: n(x.unitPrice), taxRate: n(x.taxRate) },
        }));
        const draft = { items, expectedOrderRevisionNumber: revision };
        await saveOn(w, id, { discount, ...(state === "SENT" ? {} : draft) });
      };
      await typed(first, 2.2);
      await typed(second, 8.2);
      expect(await seen(w)).toMatchObject({
        invoices: ["63.58 / 2.2 / 0 / 5.78", "34.98 / 8.2 / 0 / 3.18", "110 / 0 / 0 / 10"],
        order: "208.56 / 10.4 / 0 / 18.96",
      });
      await w.edit({ C: { unitPrice: 11 } });
      expect(await seen(w)).toMatchObject({
        invoices: ["63.58 / 2.2 / 0 / 5.78", "34.98 / 8.2 / 0 / 3.18", "121 / 0 / 0 / 11"],
        order: "219.56 / 10.4 / 0 / 19.96",
      });
    },
    T,
  );

  it.each([
    ["discount", { discount: 10 }, { shippingFee: 5 }],
    ["shipping", { shippingFee: 5 }, { discount: 10 }],
  ])(
    "the %s saved on the draft, then sent and the other one typed: both stay, on the invoice and the order",
    async (_what, first, then) => {
      const w = await at("SENT");
      const { id } = await w.inv();
      const become = (status: "DRAFT" | "SENT") =>
        w.p.invoice.update({ where: { id }, data: { status } });
      await become("DRAFT");
      await w.save({}, { ...first, expectedOrderRevisionNumber: undefined });
      await become("SENT");
      const now = await saves(w, {}, then);
      expect([now.invoices, now.order]).toEqual([["95 / 10 / 5 / 0"], "95 / 10 / 5 / 0"]);
    },
    T,
  );

  it(
    "two at once: 10.00 off and 5.00 shipping typed here while the customer's cart adds 20.00",
    async () => {
      const w = await at("UNDELIVERED", { lines: [{ qty: 10, price: 10, less: 0 }] });
      all.h.switchOn.delete(w.tenantId); // with it on, a cart over this hand-made draft is refused
      const { id, lineItems } = await w.order();
      const items = [{ productId: lineItems[0].productId, qty: 12 }];
      // the office's save holds the order's row until the customer's, which has read the order, waits for it
      const real = all.h.orders.syncCompositions.bind(all.h.orders);
      let [inside, go] = [() => undefined as void, () => undefined as void];
      const reached = new Promise<void>((r) => (inside = r));
      const released = new Promise<void>((r) => (go = r));
      jest.spyOn(all.h.orders, "syncCompositions").mockImplementationOnce(async (...args) => {
        await real(...args);
        inside();
        await released;
      });
      const office = w.save({}, { discount: 10, shippingFee: 5 });
      await reached;
      const fold = { items, replaceAll: true };
      const cart = w.run(() => all.h.orders.updateOrderItems(id, fold, w.users.CUSTOMER));
      expect(await waitUntilBlocked(prismaQueryable(w.p))).toHaveLength(1);
      go();
      await Promise.all([office, cart]);
      const want = "115 / 10 / 5 / 0";
      expect(await seen(w)).toMatchObject({ invoices: [want], order: want });
    },
    T,
  );

  /** The order page's save, committed, its invoice not brought up to date until `finish` (the switch is off). */
  const orderPageSaves = async (w: World, shippingFee: number) => {
    const real = all.h.orders.reconcileOrderAfterEdit.bind(all.h.orders);
    let [inside, go] = [() => undefined as void, () => undefined as void];
    const reached = new Promise<void>((r) => (inside = r));
    const released = new Promise<void>((r) => (go = r));
    jest.spyOn(all.h.orders, "reconcileOrderAfterEdit").mockImplementationOnce(async (...args) => {
      inside();
      await released;
      return real(...args);
    });
    const saved = w.edit({ A: { notes: "x" } }, "TENANT_ADMIN", { shippingFee });
    await Promise.race([reached, saved]);
    return () => (go(), saved);
  };
  /** Runs `then` once the invoice page's save has read the sale and before it gets the order's lock. */
  const beforeTheLock = (then: () => Promise<unknown>) => {
    const real = all.h.orders.updateOrderItems.bind(all.h.orders);
    jest.spyOn(all.h.orders, "updateOrderItems").mockImplementationOnce(async (...args) => {
      await then();
      return real(...args);
    });
  };

  it(
    "shipping 8.00 saved on the order page while 10.00 off is typed here: reload, and then both are there",
    async () => {
      const w = await at("SENT");
      all.h.switchOn.delete(w.tenantId);
      let finish = async (): Promise<unknown> => undefined;
      beforeTheLock(async () => (finish = await orderPageSaves(w, 8)));
      expect(await refusal(w.save({}, { discount: 10 }))).toBe("409 INVOICE_STALE");
      await finish();
      await w.save({}, { discount: 10 });
      const want = "98 / 10 / 8 / 0";
      expect(await seen(w)).toMatchObject({ invoices: [want], order: want });
    },
    T,
  );

  it(
    "the same save sent again after a lost answer: nothing twice, and the invoice holds what the page reads back as saved",
    async () => {
      const w = await at("SENT", { paid: [100] });
      const [dto, { id }] = [
        (await w.body({}, { discount: 10, shippingFee: 5 })) as any,
        await w.inv(),
      ];
      const send = () => w.run(() => all.h.invoicesService.update(id, dto, w.users.TENANT_ADMIN));
      await send();
      const now = await seen(w);
      expect(now).toMatchObject({
        invoices: ["95 / 10 / 5 / 0"],
        order: "95 / 10 / 5 / 0",
        credit: 5,
      });
      expect(await refusal(send())).toBe("409 INVOICE_STALE"); // the page then reads again and says Saved
      expect(await seen(w)).toEqual(now);
    },
    T,
  );

  it(
    "the order page saved shipping 8.00 and its invoice is still behind: 10.00 off typed here keeps the 8.00",
    async () => {
      const w = await at("SENT");
      all.h.switchOn.delete(w.tenantId);
      const finish = await orderPageSaves(w, 8);
      await w.save({}, { discount: 10 });
      await finish();
      const want = "98 / 10 / 8 / 0";
      expect(await seen(w)).toMatchObject({ invoices: [want], order: want });
    },
    T,
  );

  it(
    "the order's discount moves while shipping is typed here: reload; a price alone never meets that",
    async () => {
      const w = await at("SENT");
      const { id } = await w.order();
      const moves = (discountAmount: number) => () =>
        w.p.order.update({ where: { id }, data: { discountAmount, total: 100 - discountAmount } });
      beforeTheLock(moves(4));
      expect(await refusal(w.save({}, { shippingFee: 5 }))).toBe("409 INVOICE_STALE");
      beforeTheLock(moves(0));
      await w.save({ A: { unitPrice: 7 } });
      expect(await seen(w)).toMatchObject({
        invoices: ["110 / 0 / 0 / 0"],
        order: "110 / 0 / 0 / 0",
      });
    },
    T,
  );

  it(
    "an older invoice whose tax counts the order's 10.00 off but that shows none: shipping 5.00 adds 5.00",
    async () => {
      const w = await at("SENT", { off: 10, taxRate: "10" });
      const { id } = await w.inv();
      await w.p.invoice.update({ where: { id }, data: { discount: 0, taxAmount: 9, total: 109 } });
      const now = await saves(w, {}, { shippingFee: 5 });
      expect([now.invoices, now.order]).toEqual([["114 / 0 / 5 / 9"], "104 / 10 / 5 / 9"]);
    },
    T,
  );

  it(
    "10.00 off on both, typed as 0 on purpose beside shipping 5.00: the order's goes too",
    async () => {
      const w = await at("SENT", { off: 10 });
      const now = await saves(w, {}, { discount: 0, shippingFee: 5 });
      expect([now.invoices, now.order]).toEqual([["105 / 0 / 5 / 0"], "105 / 0 / 5 / 0"]);
    },
    T,
  );

  // every pair: 4.00 off and/or 2.00 shipping typed, over what the invoices have and the order beside it; a shipping nobody
  // typed stays as it is on both, a discount nobody typed follows the invoices when they have one
  it.each([
    ["discount", "has it", "equal", "101 / 4 / 5 / 0", "101 / 4 / 5 / 0"],
    ["discount", "has it", "higher", "101 / 4 / 5 / 0", "104 / 4 / 8 / 0"],
    ["discount", "has it", "lower", "101 / 4 / 5 / 0", "98 / 4 / 2 / 0"],
    ["discount", "has none", "equal", "96 / 4 / 0 / 0", "96 / 4 / 0 / 0"],
    ["discount", "has none", "higher", "96 / 4 / 0 / 0", "99 / 4 / 3 / 0"],
    [
      "discount",
      "one of two has it",
      "equal",
      "55 / 10 / 5 / 0 + 36 / 4 / 0 / 0",
      "91 / 14 / 5 / 0",
    ],
    [
      "discount",
      "one of two has it",
      "higher",
      "55 / 10 / 5 / 0 + 36 / 4 / 0 / 0",
      "94 / 14 / 8 / 0",
    ],
    [
      "discount",
      "one of two has it",
      "lower",
      "55 / 10 / 5 / 0 + 36 / 4 / 0 / 0",
      "88 / 14 / 2 / 0",
    ],
    ["shipping", "has it", "equal", "92 / 10 / 2 / 0", "92 / 10 / 2 / 0"],
    ["shipping", "has it", "higher", "92 / 10 / 2 / 0", "92 / 10 / 2 / 0"],
    ["shipping", "has it", "lower", "92 / 10 / 2 / 0", "92 / 10 / 2 / 0"],
    ["shipping", "has none", "equal", "102 / 0 / 2 / 0", "102 / 0 / 2 / 0"],
    ["shipping", "has none", "higher", "102 / 0 / 2 / 0", "99 / 3 / 2 / 0"],
    [
      "shipping",
      "one of two has it",
      "equal",
      "55 / 10 / 5 / 0 + 42 / 0 / 2 / 0",
      "97 / 10 / 7 / 0",
    ],
    [
      "shipping",
      "one of two has it",
      "higher",
      "55 / 10 / 5 / 0 + 42 / 0 / 2 / 0",
      "97 / 10 / 7 / 0",
    ],
    [
      "shipping",
      "one of two has it",
      "lower",
      "55 / 10 / 5 / 0 + 42 / 0 / 2 / 0",
      "97 / 10 / 7 / 0",
    ],
    ["both", "has it", "equal", "98 / 4 / 2 / 0", "98 / 4 / 2 / 0"],
    ["both", "has it", "higher", "98 / 4 / 2 / 0", "98 / 4 / 2 / 0"],
    ["both", "has it", "lower", "98 / 4 / 2 / 0", "98 / 4 / 2 / 0"],
    ["both", "has none", "equal", "98 / 4 / 2 / 0", "98 / 4 / 2 / 0"],
    ["both", "has none", "higher", "98 / 4 / 2 / 0", "98 / 4 / 2 / 0"],
    ["both", "one of two has it", "equal", "55 / 10 / 5 / 0 + 38 / 4 / 2 / 0", "93 / 14 / 7 / 0"],
    ["both", "one of two has it", "higher", "55 / 10 / 5 / 0 + 38 / 4 / 2 / 0", "93 / 14 / 7 / 0"],
    ["both", "one of two has it", "lower", "55 / 10 / 5 / 0 + 38 / 4 / 2 / 0", "93 / 14 / 7 / 0"],
  ])(
    "%s typed, invoices: %s, the order's own: %s",
    async (typed, state, order, invoices, after) => {
      const w = await at("SENT");
      const ids = state === "one of two has it" ? await split(w) : [(await w.inv()).id];
      const [discount, shippingFee] = state === "has none" ? [0, 0] : [10, 5];
      const first = await w.p.invoice.findUniqueOrThrow({ where: { id: ids[0] } });
      const had = { discount, shippingFee, total: n(first.subtotal) - discount + shippingFee };
      await w.p.invoice.update({ where: { id: ids[0] }, data: had });
      const by = order === "equal" ? 0 : order === "higher" ? 3 : -3;
      const own = { discountAmount: discount + by, shippingFee: shippingFee + by };
      const total = 100 - discount + shippingFee;
      await w.p.order.update({ where: { id: (await w.order()).id }, data: { ...own, total } });
      const header = {
        ...(typed !== "shipping" && { discount: 4 }),
        ...(typed !== "discount" && { shippingFee: 2 }),
      };
      const last = ids[ids.length - 1];
      await saveOn(w, last, header);
      const now = await seen(w);
      expect([now.invoices.join(" + "), now.order]).toEqual([invoices, after]);
      await saveOn(w, last, {});
      expect(await seen(w)).toEqual(now);
    },
    T,
  );

  it(
    "discount typed, an undelivered order's one draft 10.00 off and 5.00 shipping, the order 13.00 and 8.00: the draft takes the order's shipping, and the check says so",
    async () => {
      const w = await at("UNDELIVERED");
      const [{ id }, order] = [await w.inv(), await w.order()];
      const had = { discount: 10, shippingFee: 5, total: 95 };
      await w.p.invoice.update({ where: { id }, data: had });
      const own = { discountAmount: 13, shippingFee: 8, total: 95 };
      await w.p.order.update({ where: { id: order.id }, data: own });
      const now = await saves(w, {}, { discount: 4 });
      expect([now.invoices, now.order]).toEqual([["104 / 4 / 8 / 0"], "104 / 4 / 8 / 0"]);
    },
    T,
  );

  it.each(["SENT", "UNDELIVERED"] as State[])(
    "a line with 5.00 off of its own and 10.00 off typed on the invoice (%s): both stand, on the invoice and the order",
    async (state) => {
      const w = await at(state, { lines: [{ qty: 10, price: 6, less: 5 }, LINES[1]] });
      const now = await saves(w, {}, { discount: 10 });
      expect([now.invoices, now.order]).toEqual([["85 / 10 / 0 / 0"], "85 / 10 / 0 / 0"]);
      const billed = (await w.inv()).items.map((i: any) => [n(i.subtotal), n(i.lineDiscount)]);
      expect(billed.sort((a: number[], b: number[]) => a[0] - b[0])).toEqual([
        [40, 0],
        [55, 5],
      ]);
      const sold = (await w.order()).lineItems.map((l: any) => n(l.subtotal));
      expect(sold.sort((a: number, b: number) => a - b)).toEqual([40, 55]);
    },
    T,
  );

  const deposit = async (o: Opt, paid: number) => {
    const w = await at("UNDELIVERED", o);
    const data = { status: "SENT" as const, depositPercent: 50, sentAt: new Date() };
    await w.p.invoice.updateMany({ where: { tenantId: w.tenantId }, data });
    await w.pay(paid);
    return w;
  };
  it.each([
    ["discount 5.00", { discount: 5 }, "104.5 / 5 / 0 / 9.5", 3.5, "PAID"],
    ["shipping 5.00", { shippingFee: 5 }, "115 / 0 / 5 / 10", 0, "PARTIAL"],
  ])(
    "a deposit's invoice paid in full by its line discount, 8 % tax then and 10 % now: %s takes it along",
    async (_what, header, want, credit, status) => {
      const w = await deposit({ lines: [{ qty: 6, price: 20, less: 20 }], taxRate: "8" }, 108);
      const { id } = await w.inv();
      await w.p.invoice.update({ where: { id }, data: { status: "PAID", paidAt: new Date() } });
      await all.taxNow(w.tenantId, "10");
      const now = await saves(w, {}, header);
      expect([now.invoices, now.order, now.credit]).toEqual([[want], want, credit]);
      expect((await w.inv()).status).toBe(status);
    },
    T,
  );
  it.each([
    ["the discount back to 0", {}, { discount: 0 }, "100 / 0 / 0 / 0"],
    ["one more piece", { A: { qty: 11 } }, {}, "96 / 10 / 0 / 0"],
    ["shipping 5.00", {}, { shippingFee: 5 }, "95 / 10 / 5 / 0"],
  ])(
    "a deposit's invoice with 95.00 paid, 10.00 off makes it paid, then %s",
    async (_what, change, header, want) => {
      const w = await deposit({}, 95);
      await w.save({}, { discount: 10 });
      expect((await w.inv()).status).toBe("PAID");
      await w.save(change, header);
      expect(await seen(w)).toMatchObject({ invoices: [want], order: want, credit: 5 });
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

  it.each([["recorded"], ["not recorded"]])(
    "above the goods of a line with its own discount (%s on the bill): that one gives way first, down to a total of 0.00",
    async (bill) => {
      const w = await at("SENT", { lines: [{ qty: 10, price: 10, less: 50 }] });
      if (bill === "not recorded")
        await w.p.invoiceItem.updateMany({
          where: { invoiceId: (await w.inv()).id },
          data: { lineDiscount: null },
        });
      const typed = async (discount: number) => (await saves(w, {}, { discount })).order;
      expect(await typed(60)).toBe("0 / 60 / 0 / 0");
      expect(n((await w.inv()).items[0].lineDiscount)).toBe(50); // in full, so the way back knows it
      expect(await refusal(w.save({}, { discount: 100.01 }))).toBe("400 MONEY_INVARIANT");
      expect(await typed(0)).toBe("50 / 0 / 0 / 0");
      // on one of two invoices the line keeps its own, so the discount stops at that invoice's goods
      const two = await at("SENT", { lines: [{ qty: 10, price: 10, less: 50 }, LINES[1]] });
      const [first] = await split(two);
      expect(await refusal(saveOn(two, first, { discount: 60 }))).toBe("400 MONEY_INVARIANT");
    },
    T,
  );

  it(
    "W-2913: a lower price below the order's discount goes through when the discount goes down with it",
    async () => {
      const w = await at("SENT", { lines: [LINES[0]], off: 50 });
      // W-3453: no longer the order's refusal; a sent invoice's own page still doesn't go to 0.00
      expect(await refusal(w.save({ A: { unitPrice: 4 } }))).toBe("409 INVOICE_EDIT_REFUSED");
      const now = await saves(w, { A: { unitPrice: 4 } }, { discount: 30 });
      expect([now.invoices, now.order]).toEqual([["10 / 30 / 0 / 0"], "10 / 30 / 0 / 0"]);
    },
    T,
  );
});
