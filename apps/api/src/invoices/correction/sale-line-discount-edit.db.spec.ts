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

  const FREE = BOXES(12, 35).lines![0];
  /** A sent sale of 12 boxes at 35.00, 2 of them free (350.00), beside `more`; an `off` on all of it. */
  const freeBoxes = async (more: Line[] = [], off = 0) => {
    const w = await at("SENT", { lines: [FREE, ...more], off });
    const where = { tenantId: w.tenantId };
    const data = { promoFreeUnits: 2, subtotal: 350 };
    await w.p.orderItem.updateMany({ where: { ...where, unitPrice: 35 }, data });
    await w.p.invoiceItem.updateMany({ where: { invoice: where, unitPrice: 35 }, data });
    const { items } = await w.inv();
    const subtotal = roundMoney(items.reduce((s: number, i: any) => s + n(i.subtotal), 0));
    const figures = { data: { subtotal, total: roundMoney(subtotal - off) }, where };
    await w.p.order.updateMany(figures);
    await w.p.invoice.updateMany(figures);
    return w;
  };
  /** Less a typed 10.00: 340.00. */
  const withFree = async () => {
    const w = await freeBoxes();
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
    const { id: invoiceItemId } = items.find((i: any) => w.nameOf(i) === "A")!;
    const line = { tenantId: w.tenantId, invoiceItemId, amount, qty: 2 };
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

  /** A void invoice of the same goods. */
  const voidBehind = async (w: World) => {
    const { items, payments: _p, id: _id, ...head } = (await w.inv()) as any;
    (void _p, _id);
    const rows = items.map(({ id: _row, invoiceId: _i, ...row }: any) => (void _row, _i, row));
    const gone = { ...head, invoiceNumber: `${head.invoiceNumber}-V`, status: "VOID" };
    await w.p.invoice.create({ data: { ...gone, items: { create: rows } } });
  };

  it.each<[string, () => Promise<World>, number, number, object, string, string]>([
    ["free units", () => freeBoxes([GOODS]), 350, 0, { unitPrice: 28 }, "50", "386"],
    ["free units, paid", () => freeBoxes([GOODS]), 350, 50, { unitPrice: 28 }, "50", "386"],
    ["a void bill", () => at("SENT", { lines: TWO }), 50, 0, { unitPrice: 4 }, "50", "90"],
    ["a void bill, paid", () => at("SENT", { lines: TWO }), 50, 50, { unitPrice: 4 }, "50", "90"],
  ])(
    "row 16: a line given away beside another, %s: a lower price leaves it at 0.00",
    async (what, start, all, paid, change, kept0, cleared) => {
      const w = await start();
      if (what.startsWith("a void bill")) await voidBehind(w);
      await w.save(less(all));
      expect((await seen(w)).invoices).toEqual([`50: 0 less ${all}, 50 less 0`]);
      if (paid) await w.pay(paid);
      const now = await saves(w, { A: change });
      expect(now).toMatchObject({ invoices: [`${kept0}: 0 less ${all}, 50 less 0`], credit: 0 });
      expect(now.order.split(":")[0]).toBe(kept0);
      const back = await saves(w, less(0));
      expect([back.invoices[0], back.order].map((s) => s.split(":")[0])).toEqual([
        cleared,
        cleared,
      ]);
    },
    T,
  );

  it(
    "row 16: two lines of free units whose discounts would take all of it: saved without them, not refused",
    async () => {
      const w = await freeBoxes([FREE]);
      await w.save({ A: { discount: 340 }, B: { discount: 340 } });
      const change = { A: { unitPrice: 28 }, B: { unitPrice: 28 } };
      expect(await checked(w, change)).toBeNull();
      expect(await saves(w, change)).toMatchObject(both("672: 336 less 0, 336 less 0"));
    },
    T,
  );

  it(
    "row 16: the rest is worth no more than the order's own discount: saved without the line's, not refused",
    async () => {
      const w = await freeBoxes([GOODS], 10);
      await w.save(less(350));
      const change = { A: { unitPrice: 28 }, B: { unitPrice: 1 } };
      expect(await checked(w, change)).toBeNull();
      expect(await saves(w, change)).toMatchObject(both("336: 336 less 0, 10 less 0"));
    },
    T,
  );

  it(
    "row 16: alone on its invoice, the sale's other line on another: saved without it, not refused",
    async () => {
      const w = await freeBoxes([GOODS]);
      await w.save(less(10));
      await w.split();
      expect(await checked(w, { A: { unitPrice: 0.7 } })).toBeNull();
      const now = await saves(w, { A: { unitPrice: 0.7 } });
      expect(now.invoices).toEqual(["8.4: 8.4 less 0", "50: 50 less 0"]);
      expect(now.order.split(":")[0]).toBe("58.4");
    },
    T,
  );

  /** A's price, and a new line of product `i` at 60.00, in one save. */
  const withNew = async (w: World, i: number, unitPrice: number) => {
    const { id } = await w.inv();
    const dto: any = await w.body({ A: { unitPrice } });
    dto.items.push({ productId: w.products[i].id, description: "N", qty: 12, unitPrice: 5 });
    return refusal(w.run(() => all.h.invoicesService.update(id, dto, w.users.TENANT_ADMIN)));
  };
  it.each([
    ["on the same invoice: 0.00 stays", false, ["60"]],
    ["on the sale's other one: no invoice at 0.00", true, ["336", "110"]],
  ])(
    "row 16: a lower price on a line given away, and a new line in the same save %s",
    async (_what, two, invoices) => {
      const w = await freeBoxes(two ? [GOODS] : []);
      await w.save(less(340));
      if (two) await w.split();
      expect(await withNew(w, two ? 1 : 0, 28)).toBe("saved");
      const now = await seen(w);
      expect(now.invoices.map((i) => i.split(":")[0])).toEqual(invoices);
      await w.save();
      expect(await seen(w)).toEqual(now);
    },
    T,
  );

  /**
   * Row 17, one table against a plain calculation: a discount on 12 boxes at 35.00, then a change beside it. Right is the
   * goods by count and price, less the discount in the box, never below 0. Then it is cleared: right is the goods.
   */
  interface Case {
    kind: string;
    start: number | "all of it";
    alone: boolean;
    change: string;
    typed: number | undefined;
  }
  const CHANGES: Record<string, (amount: number) => object> = {
    nothing: () => ({}),
    "price 28.00": () => ({ unitPrice: 28 }),
    "price 0.50": () => ({ unitPrice: 0.5 }),
    "1 box at the same amount": (amount) => ({ boxes: 1, unitPrice: amount }),
    "11 boxes and 5 pieces": () => ({ boxes: 11, pieces: 5 }),
  };
  const SAME = "1 box at the same amount";
  const cases: Case[] = ["ordinary", "free units", "a void bill"].flatMap((kind) =>
    ([0.01, 10, "all of it"] as const).flatMap((start) =>
      [true, false].flatMap((alone) =>
        Object.keys(CHANGES).flatMap((change) =>
          [undefined, 5].map((typed) => ({ kind, start, alone, change, typed })),
        ),
      ),
    ),
  );
  const possible = (c: Case) => c.start !== "all of it" || (!c.alone && c.change !== SAME);
  const few = (c: Case) => (c.start === 0.01) === c.alone && (c.typed == null || c.change === SAME);
  const plain = async (w: World, { kind, start, alone, change, typed }: Case) => {
    if (kind === "a void bill") await voidBehind(w);
    const was = kind === "free units" ? 350 : 420;
    const first = start === "all of it" ? was : start;
    await w.save(less(first));
    const now = { boxes: 12, pieces: 0, unitPrice: 35, discount: typed ?? first };
    Object.assign(now, CHANGES[change](roundMoney(was - first)));
    const goods = async () => {
      const a = (await w.inv()).items.find((i: any) => w.nameOf(i) === "A")!;
      return roundMoney((now.boxes + now.pieces / 10 - n(a.promoFreeUnits)) * now.unitPrice);
    };
    const is = async (change: object, due: (goods: number) => [number, number]) => {
      const got = await saves(w, { A: change }, await kept(w));
      await w.save();
      expect(await seen(w)).toEqual(got);
      const [amount, off] = due(await goods());
      const total = `${roundMoney(amount + (alone ? 0 : 50))}`;
      expect(got.invoices[0].split(", 50")[0]).toBe(`${total}: ${amount} less ${off}`);
      expect(got.order.split(":")[0]).toBe(total);
    };
    await is({ ...now, qty: now.boxes * 10 + now.pieces }, (all) => {
      const left = Math.max(0, roundMoney(all - now.discount));
      // as on master: alone on its invoice, such a line is billed in full before the invoice would be at 0.00
      return alone && !left && kind !== "ordinary" ? [all, 0] : [left, now.discount];
    });
    await is({ discount: 0 }, (all) => [all, 0]);
  };
  it.each(cases.filter((c) => possible(c) && few(c)))(
    "row 17: $kind, alone $alone, $start off: $change, typed $typed",
    async (c) => {
      const lines = c.alone ? [] : [GOODS];
      const free = c.kind === "free units";
      await plain(free ? await freeBoxes(lines) : await at("SENT", { lines: [FREE, ...lines] }), c);
    },
    T,
  );

  it(
    "row 16: a void bill, 1 x 50.00 less 0.01, then price 49.99, then cleared: 49.98, 49.99",
    async () => {
      const w = await at("SENT", { lines: [{ qty: 1, price: 50, less: 0 }] });
      await voidBehind(w);
      expect((await saves(w, less(0.01))).invoices).toEqual(["49.99: 49.99 less 0.01"]);
      const now = await saves(w, { A: { unitPrice: 49.99 } });
      expect(now.invoices).toEqual(["49.98: 49.98 less 0.01"]);
      expect(await saves(w, less(0))).toMatchObject(both("49.99: 49.99 less 0"));
    },
    T,
  );

  /** A sent sale whose discounts are as master stores them: no typing on a sent sale there. */
  const stored = async (o: Opt, state: State = "UNDELIVERED") => {
    const w = await at(state, o);
    if (state === "NO_BILL") await w.part(5);
    const where = { tenantId: w.tenantId };
    await w.p.invoice.updateMany({ where, data: { status: "SENT" } });
    await w.p.order.updateMany({ where, data: { status: "DELIVERED" } });
    return w;
  };
  const FREE_LESS = (less: number): Line => ({
    ...BOXES(12, 35, { promoFreeUnits: 2 }).lines![0],
    less,
  });
  /** The same save on master gives the same total. */
  it.each<[string, () => Promise<World>, object, string, string, number]>([
    [
      "tax of 8.25 %",
      () => stored({ lines: [FREE_LESS(10)], taxRate: "8.25" }),
      { unitPrice: 0.7 },
      "9.09: 8.4 less 0",
      "9.09",
      0,
    ],
    [
      "paid in full",
      () => stored({ lines: [FREE_LESS(10)], paid: [340] }),
      { unitPrice: 0.7 },
      "8.4: 8.4 less 0",
      "8.4",
      331.6,
    ],
    [
      "a draft",
      () => at("UNDELIVERED", { lines: [FREE_LESS(10)] }),
      { unitPrice: 0.7 },
      "8.4: 8.4 less 0",
      "8.4",
      0,
    ],
    [
      "sold by the Case, a void bill",
      async () => {
        const [line] = BOXES(12, 35, { unitLabel: "Case" }).lines!;
        const w = await stored({ lines: [{ ...line, less: 10 }] });
        const own = { tenantId: w.tenantId, productId: w.products[0].id };
        await w.p.productUnit.create({
          data: { ...own, label: "Case", factorToBase: 10, price: "35.00" },
        });
        await voidBehind(w);
        return w;
      },
      { unitPrice: 0.7 },
      "8.4: 8.4 less 0",
      "8.4",
      0,
    ],
    [
      "45.00 off on the invoice only",
      async () => {
        const w = await stored({ lines: [{ ...GOODS, less: 45 }] });
        const where = { tenantId: w.tenantId };
        await w.p.orderItem.updateMany({ where, data: { subtotal: 50 } });
        await w.p.order.updateMany({ where, data: { subtotal: 50, total: 50 } });
        return w;
      },
      { unitPrice: 4 },
      "40: 40 less 0",
      "40",
      0,
    ],
    [
      "the order's own 10.00 and a void bill",
      async () => {
        const w = await stored({ lines: [{ qty: 7, price: 3.33, less: 5 }], off: 10 });
        await voidBehind(w);
        return w;
      },
      { qty: 4 },
      "3.32: 13.32 less 0",
      "3.32",
      0,
    ],
  ])(
    "row 18, as on master: %s, its discount left alone",
    async (_what, start, change, invoice, order, credit) => {
      const w = await start();
      const now = await saves(w, { A: change }, "qty" in change ? await kept(w) : {});
      expect([now.invoices, now.order.split(":")[0], now.credit]).toEqual([
        [invoice],
        order,
        credit,
      ]);
    },
    T,
  );

  it(
    "row 18, as on master: 5 of 10 billed: refused, nothing written",
    async () => {
      const w = await stored({ lines: [{ ...GOODS, less: 5 }] }, "NO_BILL");
      const was = await seen(w);
      expect(await refusal(w.save({ A: { unitPrice: 4 } }))).toBe("409 INVOICE_EDIT_REFUSED");
      expect(await seen(w)).toEqual(was);
    },
    T,
  );

  it(
    "row 18: a credit memo on free units with 10.00 left, beside 50.00: price 28.00 saves, as on master (at 386.00)",
    async () => {
      const w = await stored({ lines: [FREE_LESS(340), GOODS] });
      await memo(10)(w);
      expect(await checked(w, { A: { unitPrice: 28 } })).toBeNull();
      const now = await saves(w, { A: { unitPrice: 28 } });
      expect([now.invoices, now.credit]).toEqual([["50: 0 less 340, 50 less 0"], 0]);
    },
    T,
  );

  it.each([
    ["an ordinary line", false],
    ["a void bill", true],
  ])(
    "row 19: %s, 49.99 off, then 1 x 0.01 less 5.00, then cleared: 50.01",
    async (_what, voided) => {
      const w = await at("SENT", { lines: TWO });
      if (voided) await voidBehind(w);
      await w.save(less(49.99));
      const cut = { qty: 1, unitPrice: 0.01 };
      const now = await saves(w, less(5, cut), await kept(w));
      expect(now.invoices).toEqual(["50: 0 less 5, 50 less 0"]);
      expect(await saves(w, less(0))).toMatchObject(both("50.01: 0.01 less 0, 50 less 0"));
    },
    T,
  );

  it(
    "row 19: a void bill, 410.00 off, then price 28.00 and a new line of 60.00 in one save: 60.00",
    async () => {
      const w = await at("SENT", { lines: [FREE] });
      await voidBehind(w);
      await w.save(less(410));
      expect(await withNew(w, 0, 28)).toBe("saved");
      const now = await seen(w);
      expect(now.invoices[0].split(":")[0]).toBe("60");
      await w.save();
      expect(await seen(w)).toEqual(now);
    },
    T,
  );

  it.each<[string, () => Promise<World>, number]>([
    ["an ordinary line", () => at("SENT", { lines: [FREE, GOODS] }), 420],
    ["free units", () => freeBoxes([GOODS]), 350],
  ])(
    "row 19: %s given away, its price lowered and all of the other line typed off: 0.00, no credit, and back to 50.00",
    async (_what, start, all) => {
      const w = await start();
      await w.save(less(all));
      const at50 = [[`50: 0 less ${all}, 50 less 0`], "50", 0];
      const figures = (r: Awaited<ReturnType<typeof seen>>) => [
        r.invoices,
        r.order.split(":")[0],
        r.credit,
      ];
      expect(figures(await seen(w))).toEqual(at50);
      const change = { A: { unitPrice: 28 }, B: { discount: 50 } };
      expect(await w.preview(change)).toEqual({ after: 0, refuse: null });
      const now = await saves(w, change);
      expect(figures(now)).toEqual([[`0: 0 less ${all}, 0 less 50`], "0", 0]);
      expect((await w.inv()).payments).toEqual([]);
      expect(figures(await saves(w, { B: { discount: 0 } }))).toEqual(at50);
    },
    T,
  );

  /** Row 19 above on master: it refuses the typed discount itself, so its zero check was measured through the price. */
  it(
    "row 18, as on master: an ordinary line given away, its price lowered and the other's last 5.00 gone with a price: 0.00",
    async () => {
      const w = await stored({
        lines: [
          { ...FREE, less: 420 },
          { ...GOODS, less: 45 },
        ],
      });
      const change = { A: { unitPrice: 28 }, B: { unitPrice: 4.5 } };
      expect(await w.preview(change)).toEqual({ after: 0, refuse: null });
      const now = await saves(w, change);
      expect([now.invoices, now.credit]).toEqual([["0: 0 less 420, 0 less 45"], 0]);
      expect((await w.inv()).payments).toEqual([]);
      expect((await saves(w, { B: { unitPrice: 5 } })).invoices).toEqual([
        "5: 0 less 420, 5 less 45",
      ]);
    },
    T,
  );

  /** Row 20: a line that gives way to the order's own discount; either line may, so only the total and the boxes count. */
  const boxed = ({ invoices: [figure], order }: Awaited<ReturnType<typeof seen>>) => [
    figure.split(":")[0],
    order.split(":")[0],
    ...figure.match(/less [\d.]+/g)!,
  ];
  const voided = async (off: number) => {
    const w = await at("SENT", { lines: TWO, off });
    await voidBehind(w);
    return w;
  };
  it.each<[string, string, () => Promise<World>, number, string]>([
    ["an ordinary line", "A", () => at("SENT", { lines: TWO, off: 10 }), 50, "40"],
    ["a void bill", "A", () => voided(10), 50, "40"],
    ["a void bill", "B", () => voided(10), 50, "40"],
    ["free units", "A", () => freeBoxes([FREE], 10), 350, "340"],
    ["free units", "B", () => freeBoxes([FREE], 10), 350, "340"],
  ])(
    "row 20: %s, both lines given away beside the order's 10.00, then %s cleared",
    async (_what, line, start, all, due) => {
      const w = await start();
      expect(boxed(await saves(w, less(all))).slice(0, 2)).toEqual([due, due]);
      const given = boxed(await saves(w, { B: { discount: all } }));
      const now = boxed(await saves(w, { [line]: { discount: 0 } }));
      expect([given, now.slice(0, 2)]).toEqual([
        ["0", "0", `less ${all}`, `less ${all}`],
        [due, due],
      ]);
    },
    T,
  );

  it(
    "row 20: a void bill, both lines given away, then the order's 10.00 goes: still 0.00",
    async () => {
      const w = await voided(10);
      await saves(w, less(50));
      await saves(w, { B: { discount: 50 } });
      const now = await saves(w, {}, { discount: 0 });
      expect(boxed(now)).toEqual(["0", "0", "less 50", "less 50"]);
    },
    T,
  );

  it.each([
    ["ordinary lines", "A"],
    ["a void bill", "A"],
    ["a void bill", "B"],
    ["a void bill", "C"],
  ])(
    "row 20: %s, three given away beside the order's 50.00, then %s cleared: 0.00, the others keep their 50.00",
    async (what, line) => {
      const w = await at("SENT", { lines: [GOODS, GOODS, GOODS], off: 50 });
      if (what === "a void bill") await voidBehind(w);
      for (const name of ["A", "B", "C"]) await saves(w, { [name]: { discount: 50 } });
      const given = boxed(await seen(w));
      const now = boxed(await saves(w, { [line]: { discount: 0 } }));
      const box = (name: string) => `less ${name === line ? 0 : 50}`;
      expect([given, now]).toEqual([
        ["0", "0", "less 50", "less 50", "less 50"],
        ["0", "0", ...["A", "B", "C"].map(box)],
      ]);
    },
    T,
  );

  it(
    "row 20: a void bill beside the order's 50.00 and a line given away: 5.00 off A and B at 0.01, then B back: 45.00",
    async () => {
      const w = await at("SENT", { lines: [GOODS, GOODS, GOODS], off: 50 });
      await voidBehind(w);
      // without C's kept discount that save is refused: a typed discount may not leave an invoice at 0.00
      await saves(w, { C: { discount: 50 } });
      const given = boxed(await saves(w, { ...less(5), B: { unitPrice: 0.01 } }));
      const now = boxed(await saves(w, { B: { unitPrice: 5 } }));
      expect([given, now]).toEqual([
        ["0", "0", "less 5", "less 0", "less 50"],
        ["45", "45", "less 5", "less 0", "less 50"],
      ]);
    },
    T,
  );

  // the web page's own rows (page.line-discount.test.tsx) show these same totals
  it.each<[string, string, number]>([
    ["after tax", "2026-11-01", 4],
    ["before tax", "2026-12-20", 0],
  ])(
    "row 21: a void bill, the order's 50.00 and 50.00 off each of three lines, 8 % tax, the discount %s",
    async (_mode, made, tax) => {
      const w = await at("SENT", { lines: [GOODS, GOODS, GOODS], off: 50, taxRate: "8" });
      const [where, data] = [{ tenantId: w.tenantId }, { createdAt: new Date(made) }];
      await w.p.order.updateMany({ where, data });
      await w.p.invoice.updateMany({ where, data });
      await voidBehind(w);
      for (const key of ["A", "B", "C"]) await saves(w, { [key]: { discount: 50 } });
      const figures = async () => {
        const { subtotal, discount, taxAmount, total } = await w.inv();
        return [subtotal, discount, taxAmount, total].map(n);
      };
      expect(await figures()).toEqual([50, 50, tax, tax]);
      await saves(w, {}, { shippingFee: 7.5 });
      expect(await figures()).toEqual([50, 50, tax, tax + 7.5]);
    },
    T,
  );

  it(
    "row 20, as on master: 10.00 on the order line, a void bill, 4 of 10 billed: 16.00 without a discount",
    async () => {
      const w = await at("NO_BILL", { lines: [{ ...GOODS, less: 10 }] });
      await w.part(10);
      await w.voidAt(0);
      await w.p.orderItem.updateMany({
        where: { tenantId: w.tenantId },
        data: { lineDiscount: 10, subtotal: 40 },
      });
      await w.part(4);
      expect((await seen(w)).invoices).toEqual(["16: 16 less 0"]);
    },
    T,
  );

  it(
    "row 20, as on master: a line that gave way, its price set to 4.00 on the order page: 30.00",
    async () => {
      const w = await voided(10);
      await saves(w, less(50));
      await saves(w, { B: { discount: 50 } });
      const gave = (await w.order()).lineItems.find((l: any) => n(l.subtotal) === 10);
      await w.edit({ [w.nameOf(gave)]: { unitPrice: 4, billOnly: true } });
      const now = await seen(w);
      expect(boxed(now).slice(0, 2)).toEqual(["30", "30"]);
      await w.save();
      expect(await seen(w)).toEqual(now);
    },
    T,
  );

  it(
    "W-3965: a discount leaves the time a price was chosen; a new price beside it is chosen now",
    async () => {
      const w = await at("SENT", { lines: [GOODS, { ...GOODS, less: 5 }] });
      const old = new Date("2026-06-01T00:00:00.000Z");
      const own = { tenantId: w.tenantId };
      await w.p.orderItem.updateMany({ where: own, data: { pricedAt: old } });
      await w.p.invoiceItem.updateMany({ where: { invoice: own }, data: { pricedAt: old } });
      // B's discount is only on the invoice: the order follows it
      const b = { ...own, productId: w.products[1].id };
      await w.p.orderItem.updateMany({ where: b, data: { subtotal: 50, lineDiscount: null } });
      await w.p.order.updateMany({ where: own, data: { subtotal: 100, total: 100 } });
      const chosen = async () =>
        [(await w.order()).lineItems, (await w.inv()).items].map((rows: any[]) =>
          ["A", "B"].map((name) => +rows.find((r) => w.nameOf(r) === name).pricedAt === +old),
        );
      for (const typed of [8, 0]) {
        expect(await saves(w, less(typed))).toMatchObject(
          both(`${95 - typed}: ${50 - typed} less ${typed}, 45 less 5`),
        );
        expect(await chosen()).toEqual([
          [true, true],
          [true, true],
        ]);
      }
      await saves(w, less(8, { unitPrice: 4 }));
      expect(await chosen()).toEqual([
        [false, true],
        [false, true],
      ]);
    },
    T,
  );

  it(
    "row 9: a void invoice behind the line: 8.00 instead of 5.00, then 10 to 8",
    async () => {
      const w = await at("SENT", DISCOUNTED);
      await voidBehind(w);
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
