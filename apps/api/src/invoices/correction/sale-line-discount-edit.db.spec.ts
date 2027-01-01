/** W-3164: a line's own discount typed, changed and cleared on a sale's invoice, real Postgres. */
jest.mock("../invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));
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
/** 50.00 of goods. */
const GOODS: Line = { qty: 10, price: 5, less: 0 };
const n = (v: unknown) => Number(v ?? 0);

describeDb("W-3164: a line's discount on a sale's invoice, real Postgres", () => {
  let all: Awaited<ReturnType<typeof lineDiscountWorlds>>;
  beforeAll(async () => {
    all = await lineDiscountWorlds();
  }, T);
  afterAll(async () => all?.close(), T);

  const at = (state: State, o: Opt = {}) => all.world(state, { lines: [GOODS], ...o });
  const off = (w: World) => all.h.switchOn.delete(w.tenantId);
  /** Per live invoice "total: line amounts, each less its discount in full", the same of the order, credit made, stock rows. */
  const seen = async (w: World) => {
    const where = { tenantId: w.tenantId };
    const lines = (rows: any[]) =>
      [...rows]
        .sort((a, b) => w.nameOf(a).localeCompare(w.nameOf(b)))
        .map((r) => `${n(r.subtotal)} less ${n(r.lineDiscount ?? r.discount)}`)
        .join(", ");
    const invoices = await w.p.invoice.findMany({
      where: { ...where, status: { not: "VOID" } },
      orderBy: { createdAt: "asc" },
      include: { items: true },
    });
    const o = await w.order();
    const credits = await w.p.advancePayment.findMany({ where });
    return {
      invoices: invoices.map((i: any) => `${n(i.total)}: ${lines(i.items)}`),
      order: `${n(o.total)}: ${lines(o.lineItems)}`,
      credit: roundMoney(credits.reduce((s: number, c: any) => s + n(c.amount), 0)),
      stock: await w.p.stockMovement.count({ where }),
    };
  };
  const refusal = (p: Promise<unknown>) =>
    p.then(
      () => "saved",
      (e: any) => `${e.status} ${e.response?.code}`,
    );
  /** The code "What changes" says the save would be refused with. */
  const checked = async (w: World, change: object, header = {}, user = w.users.TENANT_ADMIN) => {
    const dto: any = await w.body(change, header);
    const { id } = await w.inv();
    const r: any = await w.run(() => all.h.invoicesService.previewEdit(id, dto, user));
    return r.wouldRefuse ?? r.saleEdit?.byAnswer.KEPT.wouldRefuse ?? null;
  };
  /** The preview says what the save writes, and a second plain save moves nothing. */
  const saves = async (w: World, change: any, header = {}) => {
    const { after } = await w.preview(change, header);
    await w.save(change, header);
    const now = await seen(w);
    expect(n((await w.inv()).total)).toBe(after);
    await w.save();
    expect(await seen(w)).toEqual(now);
    return now;
  };
  /** The office's answer to a lower count of shipped goods: the customer has them, so no stock moves. */
  const kept = async (w: World) => ({
    shippedLines: (await w.order()).lineItems.map((l: any) => ({
      orderItemId: l.id,
      answer: "KEPT",
    })),
  });
  const both = (figure: string) => ({ invoices: [figure], order: figure });
  const less = (discount: number, more = {}) => ({ A: { discount, ...more } });

  describe.each<[State, string]>([
    ["SENT", "on"],
    ["SENT", "off"],
    ["UNDELIVERED", "on"],
    ["UNDELIVERED", "off"],
  ])("%s, invoice edits move stock: %s", (state, moves) => {
    it(
      "rows 1 and 15: 5.00 off, 8.00, then none",
      async () => {
        const w = await at(state);
        if (moves === "off") off(w);
        const { stock } = await seen(w);
        for (const [typed, figure] of [
          [5, "45: 45 less 5"],
          [8, "42: 42 less 8"],
          [0, "50: 50 less 0"],
        ] as const)
          expect(await saves(w, less(typed))).toEqual({ ...both(figure), credit: 0, stock });
      },
      T,
    );
  });

  /** [what, the world, typed, invoice and order after] */
  const DISCOUNTED = { lines: [{ ...GOODS, less: 5 }] };
  const BOXES = (qty: number, price: number, more = {}): Opt => ({
    lines: [
      {
        qty: qty * 10,
        price,
        less: 0,
        line: { boxes: qty, pieces: 0, unitsPerBox: 10, ...more },
        product: { unitsPerBox: 10 },
      },
    ],
  });
  const TWO = [GOODS, { ...GOODS }];
  it.each<[string, State, Opt, object, object, string]>([
    ["2: count 10 to 8 keeps 5.00", "SENT", DISCOUNTED, { A: { qty: 8 } }, {}, "35: 35 less 5"],
    [
      "2: count 8 and price 4.00",
      "SENT",
      DISCOUNTED,
      { A: { qty: 8, unitPrice: 4 } },
      {},
      "27: 27 less 5",
    ],
    ["2: count 8 and 8.00 off", "SENT", DISCOUNTED, less(8, { qty: 8 }), {}, "32: 32 less 8"],
    ["3: 8.25 % tax", "SENT", { taxRate: "8.25" }, less(5), {}, "48.71: 45 less 5"],
    ["4: two boxes", "SENT", BOXES(2, 60), less(10), {}, "110: 110 less 10"],
    [
      "5: beside the order's discount",
      "SENT",
      { lines: TWO, off: 10 },
      less(5),
      {},
      "85: 45 less 5, 50 less 0",
    ],
    [
      "5: and the invoice's typed in the same save",
      "SENT",
      { lines: TWO, off: 10 },
      less(5),
      { discount: 12, shippingFee: 7.5 },
      "90.5: 45 less 5, 50 less 0",
    ],
    [
      "11: 60.00 on a line of 50.00",
      "SENT",
      { lines: TWO },
      less(60),
      {},
      "50: 0 less 60, 50 less 0",
    ],
  ])(
    "row %s",
    async (_what, state, o, change, header, figure) => {
      const w = await at(state, o);
      const answer = JSON.stringify(change).includes("qty") ? await kept(w) : {};
      expect(await saves(w, change, { ...answer, ...header })).toMatchObject(both(figure));
    },
    T,
  );

  it(
    "row 2: after a typed 5.00, count and price on the order page keep it",
    async () => {
      const w = await at("SENT");
      await w.save(less(5));
      await w.edit({ A: { qty: 8, unitPrice: 4, billOnly: true } });
      expect(await seen(w)).toMatchObject(both("27: 27 less 5"));
    },
    T,
  );

  it(
    "row 4: 12 boxes with 2 free: 10.00 off, then 20.00, the free ones stay",
    async () => {
      const w = await at("UNDELIVERED", BOXES(12, 35, { promoFreeUnits: 2 }));
      expect((await saves(w, less(10))).invoices).toEqual(["340: 340 less 10"]);
      const now = await saves(w, less(20));
      expect([now.invoices, now.order.split(":")[0]]).toEqual([["330: 330 less 20"], "330"]);
      const [line] = (await w.order()).lineItems;
      expect([n(line.promoFreeUnits), n((await w.inv()).items[0].promoFreeUnits)]).toEqual([2, 2]);
    },
    T,
  );

  /** A sent sale of 12 boxes at 35.00, 2 of them free, less a typed 10.00: 340.00. */
  const withFree = async () => {
    const w = await at("SENT", BOXES(12, 35));
    const where = { tenantId: w.tenantId };
    const data = { promoFreeUnits: 2, subtotal: 350 };
    await w.p.orderItem.updateMany({ where, data });
    await w.p.invoiceItem.updateMany({ where: { invoice: where }, data });
    await w.p.order.updateMany({ where, data: { subtotal: 350, total: 350 } });
    await w.p.invoice.updateMany({ where, data: { subtotal: 350, total: 350 } });
    await w.save(less(10));
    expect((await seen(w)).invoices).toEqual(["340: 340 less 10"]);
    return w;
  };

  it.each([
    ["unpaid", 0, 0],
    ["paid in full", 340, 331.6],
  ])(
    "row 4: free units, the price cut below the 10.00 nobody touched, %s: saved without it",
    async (_what, paid, credit) => {
      const w = await withFree();
      if (paid) await w.pay(paid);
      expect(await checked(w, { A: { unitPrice: 0.7 } })).toBeNull();
      expect(await saves(w, { A: { unitPrice: 0.7 } })).toMatchObject({
        ...both("8.4: 8.4 less 0"),
        credit,
      });
    },
    T,
  );

  it(
    "row 4: free units, price and discount in one save: the invoice has the 8.00 too, and it can be cleared",
    async () => {
      const w = await withFree();
      const now = await saves(w, less(8, { unitPrice: 28 }));
      expect(now).toMatchObject(both("328: 328 less 8"));
      expect(n((await w.inv()).items[0].discount)).toBe(8);
      expect(await saves(w, less(0))).toMatchObject(both("336: 336 less 0"));
    },
    T,
  );

  it.each([
    ["with 15.00 typed", { discount: 15 }, "393: 393 less 15"],
    ["its 10.00 left alone", {}, "398: 398 less 10"],
  ])(
    "row 4: free units before delivery, price 34.00, %s: the draft's line has what was taken off",
    async (_what, typed, figure) => {
      const w = await at("UNDELIVERED", BOXES(12, 35, { promoFreeUnits: 2 }));
      await w.save(less(10));
      expect(await saves(w, { A: { unitPrice: 34, ...typed } })).toMatchObject(both(figure));
      expect(await saves(w, less(0))).toMatchObject(both("408: 408 less 0"));
    },
    T,
  );

  it(
    "row 4: free units, 10.00 off, then a note and a shipping fee: the invoice still says 10.00, and it clears",
    async () => {
      const w = await withFree();
      expect((await saves(w, { A: { notes: "gate 4" } })).invoices).toEqual(["340: 340 less 10"]);
      const shipped = await saves(w, {}, { shippingFee: 7.5 });
      expect(shipped.invoices).toEqual(["347.5: 340 less 10"]);
      expect(await saves(w, less(0))).toMatchObject(both("357.5: 350 less 0"));
    },
    T,
  );

  it.each<[string, number, object, string]>([
    ["cleared", 0, {}, "350: 350 less 0"],
    ["now 5.00", 5, {}, "345: 345 less 5"],
    ["left alone at a new price", 0.01, { unitPrice: 34 }, "407.99: 407.99 less 0.01"],
  ])(
    "row 4: 0.01 off a line with free units, then %s: to the cent",
    async (_what, typed, more, figure) => {
      const w = await at("UNDELIVERED", BOXES(12, 35, { promoFreeUnits: 2 }));
      expect((await saves(w, less(0.01))).invoices).toEqual(["349.99: 349.99 less 0.01"]);
      const now = await saves(w, less(typed, more));
      expect([now.invoices[0], now.order.split(":")[0]]).toEqual([figure, figure.split(":")[0]]);
    },
    T,
  );

  it(
    "row 5: shipping 7.50 and the order's 10.00 stay as they are",
    async () => {
      const w = await at("SENT", { lines: TWO, off: 10 });
      await w.save({}, { shippingFee: 7.5 });
      expect(await saves(w, less(5))).toMatchObject(both("92.5: 45 less 5, 50 less 0"));
      const [i, o] = [await w.inv(), await w.order()];
      expect([i.discount, i.shippingFee, o.discountAmount, o.shippingFee].map(n)).toEqual([
        10, 7.5, 10, 7.5,
      ]);
    },
    T,
  );

  it.each([
    ["by value", "PERCENT_OF_SALE", 0.1, "49.5", 4.5],
    ["by unit", "EXCISE_PER_UNIT", 0.5, "50", 5],
  ])(
    "row 3: a category tax %s",
    async (_what, categoryTaxType, categoryTaxRate, total, levy) => {
      const w = await at("UNDELIVERED");
      const own = { tenantId: w.tenantId };
      const { id } = await w.p.trackedCategory.create({ data: { ...own, name: "Levy" } });
      const tracked = { trackedCategoryId: id };
      await w.p.product.updateMany({ where: own, data: tracked });
      const line = {
        ...tracked,
        categoryTaxType,
        categoryTaxRate,
        categoryPriceIncludesTax: false,
      };
      await w.p.orderItem.updateMany({ where: own, data: line });
      await w.p.order.updateMany({ where: own, data: { hasRegulated: true } });
      await w.edit({ A: { qty: 9 } });
      await w.edit({ A: { qty: 10 } });
      expect(await seen(w)).toMatchObject(both("55: 50 less 0"));
      expect(await saves(w, less(5))).toMatchObject(both(`${total}: 45 less 5`));
      expect(n((await w.inv()).items[0].categoryTaxAmount)).toBe(levy);
    },
    T,
  );

  it(
    "row 3: a tax-exempt customer pays no tax on it",
    async () => {
      const w = await at("SENT", { taxRate: "8.25" });
      await w.p.customer.update({ where: { id: w.customer.id }, data: { isTaxExempt: true } });
      expect(await saves(w, less(5))).toMatchObject(both("45: 45 less 5"));
    },
    T,
  );

  /** Any lower figure on a line with a credit memo, on master too. */
  const BELOW = "409 ORDER_EDIT_BELOW_CREDIT";
  const pay = (amount: number, status?: string) => (w: World) => w.pay(amount, status);
  /** A credit memo that names the line. */
  const memo = (amount: number) => async (w: World) => {
    const { id, customerId, items } = await w.inv();
    const own = { tenantId: w.tenantId, customerId, invoiceId: id, amount };
    const line = { tenantId: w.tenantId, invoiceItemId: items[0].id, amount, qty: 2 };
    const note = { ...own, creditNoteNumber: `CM-${w.tenantId.slice(0, 8)}` };
    await w.p.creditNote.create({ data: { ...note, items: { create: line } } as any });
  };
  it.each<[string, (w: World) => Promise<unknown>, number, number, number, string]>([
    ["6: paid 50.00", pay(50), 0, 5, 4.5, "saved 45 credit 5"],
    ["6: paid 20.00", pay(20), 0, 5, 4.5, "saved 45 credit 0"],
    ["6: paid 45.00 with 5.00 off, now 8.00", pay(45), 5, 8, 4.7, "saved 42 credit 3"],
    ["6: a payment still waiting", pay(50, "PENDING"), 0, 5, 4.5, ""],
    [
      "7: a credit memo of 10.00, 5.00 off",
      memo(10),
      0,
      5,
      4.5,
      `${BELOW} 50 credit 0 ORDER_EDIT_BELOW_CREDIT`,
    ],
    ["7: a credit memo of 10.00, 45.00 off", memo(10), 0, 45, 0.5, ""],
    ["all of it, with 5.00 on it already", async () => 0, 5, 50, 0.5, ""],
  ])(
    "row %s: the answer and the money of a price cut",
    async (_what, carries, was, typed, unitPrice, want) => {
      const cut = async (change: object) => {
        const w = await at("SENT", { lines: [{ ...GOODS, less: was }] });
        await carries(w);
        const check = await checked(w, change);
        const said = await refusal(w.save(change));
        const { invoices, credit } = await seen(w);
        return `${said} ${invoices[0].split(":")[0]} credit ${credit} ${check ?? ""}`.trim();
      };
      const byPrice = await cut({ A: { unitPrice } });
      const byDiscount = await cut(less(typed));
      expect(byDiscount).toBe(byPrice);
      if (want) expect(byDiscount).toBe(want);
    },
    T,
  );

  it(
    "row 8: a sale on two invoices: only the edited one moves",
    async () => {
      const w = await at("SENT", { lines: [GOODS, { qty: 10, price: 4, less: 0 }] });
      const [id, other] = await w.split();
      const figures = { id: true, qty: true, unitPrice: true, subtotal: true, discount: true };
      const rows = () => w.p.invoiceItem.findMany({ where: { invoiceId: other }, select: figures });
      const was = await rows();
      const s = await w.p.invoice.findUniqueOrThrow({ where: { id }, include: { items: true } });
      const [r] = s.items;
      const line = { id: r.id, productId: r.productId, description: r.description };
      const items = [{ ...line, qty: 10, unitPrice: 5, discount: 5 }];
      const dto: any = { expectedUpdatedAt: s.updatedAt.toISOString(), items };
      await w.run(() => all.h.invoicesService.update(id, dto, w.users.TENANT_ADMIN));
      expect(await seen(w)).toMatchObject({
        invoices: ["45: 45 less 5", "40: 40 less 0"],
        order: "85: 45 less 5, 40 less 0",
      });
      expect(await rows()).toEqual(was);
    },
    T,
  );

  it(
    "row 9: a void invoice behind the line: 8.00 instead of 5.00, then 10 to 8",
    async () => {
      const w = await at("SENT", DISCOUNTED);
      const { items, payments: _p, id: _id, ...head } = (await w.inv()) as any;
      const { id: _row, invoiceId: _i, ...row } = items[0];
      (void _p, _id, _row, _i);
      const gone = { ...head, invoiceNumber: `${head.invoiceNumber}-V`, status: "VOID" };
      await w.p.invoice.create({ data: { ...gone, items: { create: row } } });
      expect((await saves(w, less(8))).invoices).toEqual(["42: 42 less 8"]);
      const now = await saves(w, { A: { qty: 8 } }, await kept(w));
      expect([now.invoices, now.order.split(":")[0]]).toEqual([["32: 32 less 8"], "32"]);
    },
    T,
  );

  it.each(["on", "off"])(
    "row 10: a discount only the invoice has: another line changes, the order follows (switch %s)",
    async (moves) => {
      const w = await at("SENT", { lines: [{ ...GOODS, less: 5 }, GOODS] });
      if (moves === "off") off(w);
      const own = { tenantId: w.tenantId };
      const where = { ...own, productId: w.products[0].id };
      await w.p.orderItem.updateMany({ where, data: { subtotal: 50, lineDiscount: null } });
      await w.p.order.updateMany({ where: own, data: { subtotal: 100, total: 100 } });
      expect(await saves(w, { B: { qty: 12 } })).toMatchObject(both("105: 45 less 5, 60 less 0"));
    },
    T,
  );

  it(
    "row 11: 60.00 on the only line: refused as a price of 0, nothing written",
    async () => {
      const w = await at("SENT");
      const was = await seen(w);
      expect(await refusal(w.save(less(60)))).toBe("409 INVOICE_EDIT_REFUSED");
      expect(await checked(w, less(60))).toBe("INVOICE_EDIT_REFUSED");
      expect(await seen(w)).toEqual(was);
    },
    T,
  );

  it(
    "row 12: no box sent: 5.00 stays; an old token and the same body twice are stale",
    async () => {
      const w = await at("SENT", DISCOUNTED);
      await w.save({ A: { discount: undefined, notes: "gate 4" } });
      expect(await seen(w)).toMatchObject(both("45: 45 less 5"));
      const dto: any = await w.body(less(8));
      const { id } = await w.inv();
      const send = () =>
        refusal(w.run(() => all.h.invoicesService.update(id, dto, w.users.TENANT_ADMIN)));
      expect([await send(), await send()]).toEqual(["saved", "409 INVOICE_STALE"]);
      expect(await seen(w)).toMatchObject(both("42: 42 less 8"));
    },
    T,
  );

  it(
    "row 13: staff who can't change prices: the discount neither, a count beside it saves",
    async () => {
      const w = await at("SENT", DISCOUNTED);
      const user = { ...w.users.TENANT_ADMIN, role: "OPERATOR" };
      const key = "invoicing.issuedEditBy";
      const policy = { key, scopeType: "TENANT", value: "admins-and-finance", reason: "spec" };
      await w.p.policyValue.create({ data: { ...policy, tenantId: w.tenantId } as any });
      const data: any = { role: "OPERATOR", deniedPermissionGroups: ["PRICING"] };
      await w.p.user.update({ where: { id: user.sub }, data });
      const { id } = await w.inv();
      const as = async (change: object, answer = {}) => {
        const dto: any = await w.body(change, answer);
        const check = await checked(w, change, answer, user);
        return [check, await refusal(w.run(() => all.h.invoicesService.update(id, dto, user)))];
      };
      const byPrice = await as({ A: { unitPrice: 4 } });
      expect(byPrice).toEqual(["PRICE_EDIT_NOT_PERMITTED", "403 PRICE_EDIT_NOT_PERMITTED"]);
      expect(await as(less(8))).toEqual(byPrice);
      expect((await as({ A: { qty: 8 } }, await kept(w)))[1]).toBe("saved");
      expect(await seen(w)).toMatchObject(both("35: 35 less 5"));
    },
    T,
  );

  it(
    "row 14: a fee line, and a product new in this save, take no discount here",
    async () => {
      const w = await at("SENT");
      const { id: invoiceId } = await w.inv();
      const fee = { tenantId: w.tenantId, invoiceId, description: "Returned check fee" };
      const money = { qty: 1, unitPrice: 25, subtotal: 25, systemKind: "NSF_FEE" };
      await w.p.invoiceItem.create({ data: { ...fee, ...money } as any });
      await w.p.invoice.update({ where: { id: invoiceId }, data: { subtotal: 75, total: 75 } });
      expect(await refusal(w.save({ new: { discount: 1 } }))).toBe("400 INVOICE_SALE_LINE_REFUSED");
      const dto: any = await w.body();
      const { id: productId } = w.products[0];
      dto.items.push({ productId, description: "A", qty: 1, unitPrice: 5, discount: 1 });
      const send = () => all.h.invoicesService.update(invoiceId, dto, w.users.TENANT_ADMIN);
      expect(await refusal(w.run(send))).toBe("400 INVOICE_SALE_LINE_REFUSED");
    },
    T,
  );
});
