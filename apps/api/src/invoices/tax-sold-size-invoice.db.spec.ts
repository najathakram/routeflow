/**
 * W-3068 (real Postgres, throwaway `qa-w3068-*` tenants): the invoice doors of ../orders/tax-sold-size.db.spec.ts. The tax on an
 * invoice and the pieces in the state report follow the pack the line was SOLD in. A number in brackets is master's.
 */
jest.mock("./invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({ NotificationsService: jest.fn() }));

import { describeDb } from "../common/testing/db-spec";
import { runWithImpersonation } from "../tenant/impersonation-context";
import {
  A,
  A_BOXES,
  B,
  buildSoldPackWorlds,
  type Sold,
  type SoldPackWorld,
} from "../orders/testing/sold-pack-world.db.spec";
import { creditByLineOf } from "./invoice-edit-policy";

type World = SoldPackWorld;
const cents = (n: number) => Math.round(n * 100) / 100;

describeDb("W-3068: the invoice doors", () => {
  let worlds: Awaited<ReturnType<typeof buildSoldPackWorlds>>;
  beforeAll(async () => {
    worlds = await buildSoldPackWorlds("tax-sold-size-invoice.db.spec.ts");
  }, 120_000);
  afterAll(() => worlds?.cleanup(), 120_000);

  const right = (s: Sold, qty: number, price = s.price) => {
    const pieces = qty * (s.from ?? 1);
    const tax = cents(pieces * 0.1);
    return { invTax: tax, invTotal: cents(qty * price + tax), pieces, reported: tax };
  };
  /** Two more saves with nothing changed: no figure and no state report row moves. */
  async function settled(w: World, want: Record<string, unknown>, save = () => w.plainSave()) {
    expect(await w.figures()).toMatchObject(want);
    const before = [await w.figures(), await w.ledgerRows()];
    await save();
    await save();
    expect([await w.figures(), await w.ledgerRows()]).toEqual(before);
  }

  describe.each<[string, Sold]>([
    ["A: a single, now a pack of 24", A],
    ["A counted as boxes", A_BOXES],
    ["B: a standing order's pack of 24, now a single", B],
  ])("%s", (_n, sold) => {
    const up = sold.price + 1;

    it("bulk price [A 8.40, B 37.10]", async () => {
      const w = await worlds.world(sold);
      await w.sent();
      await w.repack();
      await w.bulkPrice(up);
      await settled(w, right(sold, 1, up));
    });

    it("voided and billed again [pieces: A 24, B 1]", async () => {
      const w = await worlds.world(sold);
      await w.sent();
      await w.repack();
      await w.voidAndBillAgain();
      await settled(w, right(sold, 1));
    });

    it("price changed, then voided and billed again", async () => {
      const w = await worlds.world(sold);
      await w.sent();
      await w.repack();
      await w.edit({ unitPrice: up, overrideReason: "x" });
      await w.voidAndBillAgain();
      await settled(w, right(sold, 1, up));
    });

    it.each<[string, any, number]>([
      ["price + 1", { unitPrice: up }, 1],
      ["quantity 2", { qty: 2 }, 2],
    ])("on the invoice, stock switch on: %s", async (_c, change, qty) => {
      const w = await worlds.world(sold, true);
      await w.sent();
      await w.repack();
      await w.editInvoice(change);
      await settled(w, right(sold, qty, change.unitPrice));
    });

    it("on the invoice, paid in full, price + 1: owes 1.00, no payment cut, no credit", async () => {
      const w = await worlds.world(sold, true);
      await w.sent();
      await w.pay();
      await w.repack();
      await w.editInvoice({ unitPrice: up });
      await settled(w, { ...right(sold, 1, up), state: "PARTIAL" });
      const where = { tenantId: w.tenantId };
      const paid = (await w.p.invoicePayment.findMany({ where })).map((x) => Number(x.amount));
      expect(paid).toEqual([right(sold, 1).invTotal]);
      expect(await w.p.advancePayment.count({ where })).toBe(0);
    });

    it("billed in two parts, one before and one after the change", async () => {
      const w = await worlds.world(sold);
      await w.pending(cents(right(sold, 1).invTax * 2), 2);
      await w.billPart(1);
      await w.repack();
      await w.billPart(1);
      const taxes = (await w.invoices()).map((i) => Number(i.items[0].categoryTaxAmount));
      expect(taxes).toEqual([right(sold, 1).invTax, right(sold, 1).invTax]);
    });

    it("Update from order, then sent [pieces: A 48, B 2]", async () => {
      const w = await worlds.world(sold);
      await w.pending(right(sold, 1).invTax);
      await w.bill();
      await w.repack();
      await w.edit({ qty: 2 });
      await w.updateFromOrder();
      await w.deliver();
      await w.send();
      await settled(w, right(sold, 2));
    });

    describe.each([["draft"], ["sent"]])("an invoice with no order, %s", (state) => {
      const saved = (w: World) => () => w.editInvoice({});
      it.each<[string, (w: World) => Promise<unknown>, number, number]>([
        ["price + 1 [B 37.10]", (w) => w.editInvoice({ unitPrice: up }), 1, up],
        ["quantity 2 [B 72.20]", (w) => w.editInvoice({ qty: 2 }), 2, sold.price],
        ["bulk price [A 8.40, B 37.10]", (w) => w.bulkPrice(up), 1, up],
      ])("%s", async (_c, act, qty, price) => {
        const w = await worlds.world(sold);
        await w.invoiceAlone();
        if (state === "sent") await w.send();
        await w.repack();
        await act(w);
        const { invTax, invTotal } = right(sold, qty, price);
        await settled(
          w,
          state === "sent" ? right(sold, qty, price) : { invTax, invTotal },
          saved(w),
        );
      });
    });

    it.each<[string, any, number]>([
      ["price + 1 [A 8.40]", { unitPrice: up }, 1],
      ["quantity 2 [A 14.80]", { qty: 2 }, 2],
    ])("the open new invoice form saved again: %s", async (_c, change, qty) => {
      const w = await worlds.world(sold);
      await w.invoiceAlone();
      await w.repack();
      await w.editInvoice(change, false);
      const { invTax, invTotal } = right(sold, qty, change.unitPrice);
      await settled(w, { invTax, invTotal }, () => w.editInvoice({}, false));
      await w.editInvoice({ qty: 3 }, false);
      expect(await w.figures()).toMatchObject({ invTax: right(sold, 3).invTax });
    });

    it("the same form over an order's draft bill, price + 1 [A 8.40, B 37.10]", async () => {
      const w = await worlds.world(sold);
      await (sold.from ? w.generate() : w.createSale());
      await w.deliver();
      await w.repack();
      await w.editInvoice({ unitPrice: up }, false);
      expect(await w.figures()).toMatchObject(right(sold, 1, up));
      await w.plainSave(); // links the form's row to the order again: one new report row, on master too
      await settled(w, right(sold, 1, up));
    });
  });

  it("an old invoice line with no pack of its own, credited, still saves its order", async () => {
    const w = await worlds.world(B);
    await w.sent();
    const { id } = await w.invoice();
    await w.p.invoiceItem.updateMany({ where: { invoiceId: id }, data: { unitsPerBox: null } });
    await w.memo(3);
    await w.repack();
    await w.plainSave();
    await settled(w, right(B, 1));
  });

  it("percentage: a bulk price and an invoice edit keep master's money", async () => {
    const w = await worlds.world({ ...A, tax: { taxType: "PERCENT_OF_SALE", rate: 0.1 } });
    await w.invoiceAlone();
    await w.send();
    await w.repack();
    await w.bulkPrice(6);
    expect(await w.figures()).toMatchObject({ invTax: 0.6, invTotal: 6.6 });
    await w.editInvoice({ qty: 2 });
    expect(await w.figures()).toMatchObject({ invTax: 1.2, invTotal: 13.2, pieces: 2 });
  });

  // 2 singles sold, then a pack of 24 as "these were boxes": the shelf counts each as 24 pieces, the tax as 1.
  describe.each<[string, any, number]>([
    ["0.10 a piece", undefined, 0.1],
    ["10%", { taxType: "PERCENT_OF_SALE", rate: 0.1 }, 0.5],
  ])("goods back after a boxes answer, %s", (taxed, tax, each) => {
    const after = async (when: string, qty = 2) => {
      const w = await worlds.world({ ...A_BOXES, tax });
      if (when === "billed after") {
        await w.createSale(qty);
        await w.repack();
        await w.deliver();
        await w.send();
      } else {
        await w.sent(qty);
        await w.repack();
      }
      if (when === "after a plain save") await w.plainSave();
      if (when === "voided and billed again") await w.voidAndBillAgain();
      if (when === "after price 6.00") await w.edit({ unitPrice: 6, overrideReason: "x" });
      const up = when === "after price 6.00";
      const one = up ? cents(6 + (tax ? 0.6 : each)) : 5 + each;
      return { w, one, taxOne: cents(one - (up ? 6 : 5)) };
    };
    const report = async (w: World) => {
      const { pieces, reported } = await w.figures();
      const { tenantId } = w;
      const parked = await w.p.regulatedLedgerParkedReversal.count({ where: { tenantId } });
      return { pieces, reported, parked };
    };

    describe.each([
      ["sent"],
      ["after a plain save"],
      ["billed after"],
      ["voided and billed again"],
      ["after price 6.00"],
    ])("%s", (when) => {
      it("Record return takes both boxes, one after the other [first box: was 14.78]", async () => {
        const { w, one, taxOne } = await after(when);
        expect(await report(w)).toEqual({ pieces: 2, reported: cents(taxOne * 2), parked: 0 });
        const box = { boxes: 1, pieces: 0 };
        expect(await w.takeBack(box)).toEqual({ credit: one, shelf: 24 });
        expect(await report(w)).toEqual({ pieces: 1, reported: taxOne, parked: 0 });
        expect(await w.takeBack(box)).toEqual({ credit: one, shelf: 24 });
        expect(await report(w)).toEqual({ pieces: 0, reported: 0, parked: 0 });
      });

      it("Create Return of one", async () => {
        const { w, one, taxOne } = await after(when);
        await w.goodsBack();
        const { tenantId } = w;
        const back = await w.p.return.findFirstOrThrow({ where: { tenantId } });
        expect(Number(back.refundAmount)).toBe(one);
        expect(await report(w)).toEqual({ pieces: 1, reported: taxOne, parked: 0 });
      });

      it("one sold: a credit memo for the case, or for one piece of it", async () => {
        const whole = await after(when, 1);
        const memo = (w: World, boxes: number, pieces: number) =>
          w.takeBack({ boxes, pieces }, "credit-memo");
        expect(await memo(whole.w, 1, 0)).toEqual({ credit: whole.one, shelf: 24 });
        const { w, one } = await after(when, 1);
        expect(await memo(w, 0, 1)).toEqual({ credit: cents((one * 100) / 2400), shelf: 1 });
      });
    });

    it("the invoice row holds the shelf size and two more saves move nothing", async () => {
      const { w, taxOne } = await after("after a plain save");
      expect((await w.invoice()).items[0].unitsPerBox).toBe(24);
      const total = cents(10 + taxOne * 2);
      await settled(w, { invTotal: total, pieces: 2, reported: cents(taxOne * 2) });
      await w.bulkPrice(6);
      await settled(w, { invTotal: taxed === "10%" ? 13.2 : 12.2, pieces: 2 });
    });
  });

  it("goods back after a pieces answer, and from 24 to 12: the pack each was sold in", async () => {
    const a = await worlds.world(A);
    await a.sent(2);
    await a.repack();
    await a.plainSave();
    expect((await a.invoice()).items[0].unitsPerBox).toBe(1);
    expect(await a.takeBack({ boxes: 0, pieces: 1 })).toEqual({ credit: 5.1, shelf: 1 });
    const b = await worlds.world({ ...B, to: 12 });
    await b.sent(2);
    await b.repack();
    await b.plainSave();
    expect((await b.invoice()).items[0].unitsPerBox).toBe(24);
    expect(await b.takeBack({ boxes: 1, pieces: 0 })).toEqual({ credit: 38.4, shelf: 24 });
    expect(await b.figures()).toMatchObject({ pieces: 24, reported: 2.4 });
  });

  it("4 packs of 24, now 12, billed after and all back: 29.60 of 29.60 [was more than the bill]", async () => {
    const w = await worlds.world({ ...B, to: 12, price: 5 });
    await w.pending(9.6, 4);
    await w.repack();
    await w.deliver();
    await w.send();
    expect(await w.takeBack({ boxes: 0, pieces: 96 })).toEqual({ credit: 29.6, shelf: 96 });
    expect(await w.figures()).toMatchObject({ invTotal: 29.6, pieces: 0, reported: 0 });
  });

  // No order: at today's pack the save lowers 38.40 to 37.10 [master's figure], so it is no raise at any limit.
  describe.each([[38.75], [37]])("credit limit %d, an invoice with no order", (limit) => {
    it.each<[string, (w: World) => Promise<unknown>]>([
      ["edited", (w) => w.editInvoice({ unitPrice: 37 })],
      ["bulk price", (w) => w.bulkPrice(37)],
    ])("price + 1, %s", async (_n, act) => {
      const w = await worlds.world(B);
      await w.invoiceAlone();
      await w.send();
      await w.repack();
      await w.limit(limit);
      await act(w);
      expect(await w.figures()).toMatchObject({ invTotal: 39.4 });
      await expect(w.editInvoice({ unitPrice: 40 })).rejects.toMatchObject({
        response: { code: "CREDIT_LIMIT_REFUSED" },
      });
    });
  });

  // The refusal names what the customer would owe after the save, not the lower figure it is judged on.
  const office = (fn: () => Promise<unknown>) =>
    runWithImpersonation(null, fn, null, "TENANT_ADMIN");
  const refusedAt = (exposure: number, limit: number) => ({
    response: { code: "CREDIT_LIMIT_EXCEEDED", limit, exposure },
  });

  it.each([
    ["24 to a single", null],
    ["the pack never changed", 24],
  ])("limit 40, price 41.00 on the invoice, %s: refused at 43.40 [41.10]", async (_n, to) => {
    const w = await worlds.world({ ...B, to });
    await w.invoiceAlone();
    await w.send();
    if (to == null) await w.repack();
    await w.limit(40);
    const price = () => w.editInvoice({ unitPrice: 41 });
    await expect(office(price)).rejects.toMatchObject(refusedAt(43.4, 40));
  });

  it("limit 160, a bulk price + 5.00 over three invoices: refused at 173.60 [164.40], none written", async () => {
    const w = await worlds.world(B);
    for (const qty of [1, 1, 2]) await w.invoiceAlone(qty);
    const { tenantId } = w;
    await w.p.invoice.updateMany({ where: { tenantId }, data: { status: "SENT" } });
    await w.repack();
    await w.limit(160);
    await expect(office(() => w.bulkPrice(41))).rejects.toMatchObject(refusedAt(173.6, 160));
    expect((await w.invoices()).map((i) => Number(i.total))).toEqual([38.4, 38.4, 76.8]);
  });

  // 24 "pieces", saved, cleared, then 24 "boxes": the 2 singles are 48 pieces on the shelf, still sold as 2.
  describe.each<[string, (w: World) => Promise<unknown>, boolean]>([
    ["Update from order", (w) => w.updateFromOrder(), false],
    ["a bulk price", (w) => w.bulkPrice(6), true],
  ])("the answer put right, then %s", (_n, act, sent) => {
    it("no later save moves the stock [on the commit before: 23,906]", async () => {
      const w = await worlds.world(A);
      const stock = async () =>
        Number((await w.p.product.findUniqueOrThrow({ where: { id: w.product.id } })).currentStock);
      await w.createSale(2);
      await w.deliver();
      if (sent) await w.send();
      await w.setPack(24, "piece");
      await w.plainSave();
      await w.setPack(null, "piece");
      await w.setPack(24, "box");
      expect(await stock()).toBe(23_952);
      await act(w);
      await w.edit({ unitPrice: 7, overrideReason: "x" });
      await settled(w, { tax: 0.2, total: 14.2, invTotal: 14.2, pieces: 2 });
      expect(await stock()).toBe(23_952);
    });
  });

  it.each<[string, (w: World) => Promise<unknown>]>([
    ["Update from order", (w) => w.updateFromOrder()],
    ["a bulk price", (w) => w.bulkPrice(35)],
  ])(
    "4 packs of 24, now 6, %s, then a buyer's list of 1: 24 out, 2.40 [6 out, 0.60]",
    async (_n, act) => {
      const w = await worlds.world({ ...B, to: 6, reading: "box" });
      await w.generate(4);
      await w.repack();
      await w.bill();
      await act(w);
      const items = [{ productId: w.product.id, qty: 1 }];
      await w.update({ items }, w.buyer, { buyerLineIds: true });
      const { currentStock } = await w.p.product.findUniqueOrThrow({ where: { id: w.product.id } });
      expect([Number(currentStock), (await w.figures()).tax]).toEqual([976, 2.4]);
    },
  );

  describe("a full list saved after the invoice wrote the pack on the order's line [2.40 or 0.20, stock 976 or 998]", () => {
    const wrote = {
      "a bulk price": [(w: World) => w.bulkPrice(35), 35],
      "Update from order": [(w: World) => w.updateFromOrder(), 36],
    } as const;
    const stock = async (w: World) =>
      Number((await w.p.product.findUniqueOrThrow({ where: { id: w.product.id } })).currentStock);
    /** Two packs of 24 sold and billed, the pack written on the line, then the pack changed. */
    async function repacked(first: keyof typeof wrote, to: number | null) {
      const w = await worlds.world({ ...B, to, reading: "piece" });
      await w.generate(2);
      await w.bill();
      await wrote[first][0](w);
      expect((await w.line()).unitsPerBox).toBe(24);
      await w.repack();
      return w;
    }
    const page = (w: World, items: object[]) =>
      w.update({ namesLines: true, items }, w.buyer, { buyerLineIds: true });
    const doors = {
      "the customer's page": (w: World, l: any, qty: number) =>
        page(w, [{ orderItemId: l.id, productId: l.productId, qty }]),
      "an office list": (w: World, l: any, qty: number) =>
        w.update({
          replaceAll: true,
          items: [{ id: l.id, productId: l.productId, qty, unitPrice: Number(l.unitPrice) }],
        }),
    };
    const cases = (["a bulk price", "Update from order"] as const).flatMap((first) =>
      [12, null].flatMap((to) =>
        (Object.keys(doors) as Array<keyof typeof doors>).map((door) => ({ first, to, door })),
      ),
    );
    it.each(cases)("$first, the pack now $to, $door", async ({ first, to, door }) => {
      const w = await repacked(first, to);
      // The customer's page prices a bulk price from the list again (36), also when no pack ever changed: not W-3068's.
      const price = door === "the customer's page" ? 36 : wrote[first][1];
      const priced = first === "Update from order" || door === "an office list";
      for (const [qty, tax, left] of [
        [2, 4.8, 952],
        [2, 4.8, 952],
        [3, 7.2, 928],
      ]) {
        await doors[door](w, await w.line(), qty);
        const { unitPrice } = await w.line();
        const got = { ...(await w.figures()), price: Number(unitPrice), stock: await stock(w) };
        const total = Math.round((qty * price + tax) * 100) / 100;
        expect(got).toMatchObject({
          ...{ tax, invTax: tax, reported: tax, pieces: qty * 24, stock: left },
          ...(priced && { price, total, invTotal: total }),
        });
      }
    });

    it("the line removed and the product added again is sold in today's pack", async () => {
      const w = await repacked("a bulk price", 12);
      await page(w, [{ productId: w.product.id, qty: 2 }]);
      expect([(await w.figures()).tax, await stock(w)]).toEqual([2.4, 976]);
    });

    it("a box and 3 pieces typed on an office list are today's box", async () => {
      const w = await repacked("a bulk price", 12);
      const { id, productId, unitPrice } = await w.line();
      const typed = { id, productId, qty: 15, boxes: 1, pieces: 3, unitPrice: Number(unitPrice) };
      await w.update({ replaceAll: true, items: [typed] });
      expect([(await w.figures()).tax, await stock(w)]).toEqual([1.5, 985]);
    });

    it.each([
      ["a bulk price", "box", 11424],
      ["a bulk price", "piece", 952],
      ["Update from order", "box", 11424],
      ["Update from order", "piece", 952],
    ] as const)(
      "24 to single, %s, then 12 answered %s: stock %d, the line keeps its tax and price",
      async (first, reading, left) => {
        const w = await worlds.world({ ...B, to: null, reading: "piece" });
        await w.generate(2);
        await w.repack();
        await w.bill();
        await wrote[first][0](w);
        await w.setPack(12, reading);
        await w.plainSave();
        const { unitPrice } = await w.line();
        const got = [await stock(w), (await w.figures()).tax, Number(unitPrice)];
        expect(got).toEqual([left, 4.8, wrote[first][1]]);
      },
    );
  });

  // Two singles at 5.00, a pack of 24 as "pieces", billed or saved then, the pack cleared, then 24 as "these were boxes".
  describe("the invoice row stored one piece, then a boxes answer: a box back is one of the two sold [18.78]", () => {
    const wrote: Record<string, (w: World) => Promise<unknown>> = {
      "a bill in parts, Update from order": (w) => w.updateFromOrder(),
      "a price on the order": (w) => w.edit({ unitPrice: 7, overrideReason: "x" }),
      "a bill in parts, void and bill again": async (w) => {
        const { id } = await w.invoice();
        await w.run(() => w.h.invoicesService.voidInvoice(id, w.admin, { reason: "w3068" } as any));
        await w.bill();
      },
    };
    async function sold(first: string) {
      const w = await worlds.world(A);
      if (first.includes("parts")) {
        await w.generate(2);
        await w.billPart(1);
      } else await w.createSale(2);
      await w.repack();
      await wrote[first](w);
      expect((await w.invoice()).items[0].unitsPerBox).toBe(1);
      await w.setPack(null, "piece");
      await w.setPack(24, "box");
      await w.edit({ unitPrice: 7, overrideReason: "y" });
      await w.deliver();
      await w.send();
      expect(await w.figures()).toMatchObject({ invTotal: 14.2, pieces: 2, reported: 0.2 });
      return w;
    }
    const box = { boxes: 1, pieces: 0 };

    describe.each(Object.keys(wrote))("%s", (first) => {
      it("Record return: 7.10, then 7.10, and no third", async () => {
        const w = await sold(first);
        expect(await w.takeBack(box)).toEqual({ credit: 7.1, shelf: 24 });
        expect(await w.figures()).toMatchObject({ pieces: 1, reported: 0.1 });
        expect(await w.takeBack(box)).toEqual({ credit: 7.1, shelf: 24 });
        expect(await w.figures()).toMatchObject({ pieces: 0, reported: 0 });
        await expect(w.takeBack(box)).rejects.toThrow();
      });

      it("a credit memo for a box, and one from the Returns page", async () => {
        const w = await sold(first);
        expect(await w.takeBack(box, "credit-memo")).toEqual({ credit: 7.1, shelf: 24 });
        await w.goodsBack();
        const back = await w.p.return.findMany({ where: { tenantId: w.tenantId } });
        expect(back.map((r) => Number(r.refundAmount))).toEqual([7.1, 7.1]);
        expect(await w.figures()).toMatchObject({ pieces: 0, reported: 0 });
      });
    });

    // The driver's rule: what was handed over and never billed comes back first, for nothing.
    it.each([
      ["box", 24],
      ["cleared", null],
    ])("three handed over, two billed, back on the truck (%s): 0, 7.10, 7.10", async (_, now) => {
      const w = await sold("a price on the order");
      const { id } = await w.line();
      await w.p.orderItem.update({ where: { id }, data: { deliveredQty: 3 } });
      if (!now) await w.setPack(null, "piece");
      for (let n = 0; n < 3; n++) await w.goodsBack("DRIVER");
      expect(await w.refunds()).toEqual([0, 7.1, 7.1]);
    });

    it("one counted at the door, two billed, back on the truck: 7.10 each", async () => {
      const w = await sold("a price on the order");
      const { id: orderItemId, orderId, productId } = await w.line();
      const count = { type: "DELIVERED", quantityDelivered: 1, tenantId: w.tenantId };
      await w.p.deliveryMutation.create({
        data: { orderId, orderItemId, productId, ...count } as any,
      });
      await w.setPack(null, "piece");
      await w.goodsBack("DRIVER");
      expect(await w.refunds()).toEqual([7.1]);
    });
  });

  describe("billed while the pack was empty, then a pack of 12: the bill's own pieces come back for its own money", () => {
    const pcs = (pieces: number) => ({ boxes: 0, pieces });
    /** 4 packs of 24 for 20.00, the pack cleared, 2 singles for 10.00; no tax. */
    async function sold(reading = "piece", empty: number | null = null, bills = 1) {
      const w = await worlds.world({ ...B, price: 5 });
      const none = { trackedCategoryId: null };
      await w.p.product.update({ where: { id: w.product.id }, data: none });
      const bare = { trackedCategoryId: null, categoryTaxType: null, categoryTaxRate: null };
      await w.pending(0, 4, bare);
      await w.setPack(empty, "piece");
      await w.pending(0, 2, bare);
      await w.merge();
      if (bills === 2) await w.billPart(Number((await w.line()).qty));
      await w.deliver();
      if (bills === 2) await w.bill();
      const live = { tenantId: w.tenantId };
      await w.p.invoice.updateMany({ where: live, data: { status: "SENT" } });
      const billed = await w.invoices();
      expect(billed.map((i) => i.items.length)).toEqual(bills === 2 ? [1, 1] : [2]);
      expect(billed.reduce((sum, i) => sum + Number(i.total), 0)).toBe(30);
      expect(billed.flatMap((i) => i.items.map((l) => l.unitsPerBox))).toEqual([empty, empty]);
      await w.setPack(12, reading);
      return w;
    }

    it.each([
      ["piece", 98, null],
      ["piece", 98, 1],
      ["box", 1176, null],
    ])(
      "%s: all %i pieces 30.00 [68.33], and no more, emptied to %s",
      async (reading, all, empty) => {
        const w = await sold(reading, empty);
        expect(await w.takeBack(pcs(all))).toEqual({ credit: 30, shelf: all });
        await expect(w.takeBack(pcs(1))).rejects.toThrow();
      },
    );

    it.each([
      [1, 5],
      [2, 10],
    ])("%i of its own boxes: %f [32.50, 37.50], then the rest", async (boxes, credit) => {
      const w = await sold();
      expect(await w.takeBack({ boxes, pieces: 0 })).toEqual({ credit, shelf: 24 * boxes });
      expect(await w.takeBack(pcs(98 - 24 * boxes))).toMatchObject({ credit: 30 - credit });
    });

    it.each([1, 2])(
      "on %i invoices: 96 and 2 are left to credit, all back 30.00",
      async (bills) => {
        const w = await sold("piece", null, bills);
        expect(await w.leftToCredit(98)).toEqual([96, 2]);
        expect(await w.takeBack(pcs(98))).toEqual({ credit: 30, shelf: 98 });
      },
    );

    describe("2 untaxed packs of 24 on a standing order", () => {
      async function packs() {
        const w = await worlds.world(B);
        const none = { trackedCategoryId: null };
        await w.p.product.update({ where: { id: w.product.id }, data: none });
        await w.generate(2);
        await w.setPack(null, "piece");
        await w.deliver();
        await w.send();
        const { total, items } = await w.invoice();
        expect([Number(total), items[0].unitsPerBox]).toEqual([72, null]);
        return w;
      }

      it("a driver takes one back at the stop: 36.00 [0.00]", async () => {
        const w = await packs();
        await w.setPack(12, "piece");
        expect(await w.takeBack(pcs(24), "driver")).toEqual({ credit: 36, shelf: 24 });
      });

      it("three handed over, two billed, back on the truck: 0, 36.00, 36.00", async () => {
        const w = await packs();
        const { id } = await w.line();
        await w.p.orderItem.update({ where: { id }, data: { deliveredQty: 3 } });
        await w.setPack(12, "piece");
        for (let n = 0; n < 3; n++) await w.goodsBack("DRIVER");
        expect(await w.refunds()).toEqual([0, 36, 36]);
      });
    });

    it("one came back while it was empty: the rest is the other 25.00", async () => {
      const w = await sold();
      await w.setPack(null, "piece");
      expect(await w.takeBack(pcs(1))).toEqual({ credit: 5, shelf: 1 }); // as on master
      await w.setPack(12, "piece");
      expect(await w.takeBack(pcs(97))).toEqual({ credit: 25, shelf: 97 });
    });

    it("sold as singles, never a pack before: 5.00 each, two in all", async () => {
      const w = await worlds.world({ ...A, to: 12, reading: "piece" });
      const none = { trackedCategoryId: null };
      await w.p.product.update({ where: { id: w.product.id }, data: none });
      await w.sent(2);
      const { id } = (await w.invoice()).items[0];
      await w.p.invoiceItem.update({ where: { id }, data: { unitsPerBox: null } });
      expect(await w.takeBack(pcs(1))).toEqual({ credit: 5, shelf: 1 });
      await w.repack();
      expect(await w.takeBack(pcs(1))).toEqual({ credit: 5, shelf: 1 });
      await expect(w.takeBack(pcs(1))).rejects.toThrow();
    });
  });

  it.each(["billed after the change", "saved after the change"])(
    "a single, now a pack of 24, %s: one more than sold is 0.00, no question",
    async (when) => {
      const w = await worlds.world({ ...A, reading: "piece" });
      await w.generate(1);
      if (when === "saved after the change") await w.bill();
      await w.repack();
      if (when === "saved after the change") await w.plainSave();
      else await w.bill();
      await w.deliver();
      await w.send();
      const one = { boxes: 0, pieces: 1 };
      expect(await w.takeBack(one)).toEqual({ credit: 5.1, shelf: 1 });
      expect(await w.takeBack(one)).toEqual({ credit: 0, shelf: 1 }); // asked for a reason
    },
  );

  it.each([undefined, "credit-memo", "driver"] as const)(
    "4 taxed packs of 12, now 24, billed after: all back, one more is 0.00, no question (%s)",
    async (door) => {
      const w = await worlds.world({ from: 12, to: 24, price: 36, reading: "piece" });
      await w.generate(4);
      await w.repack();
      await w.deliver();
      await w.send();
      const pcs = (pieces: number) => ({ boxes: 0, pieces });
      expect(await w.takeBack(pcs(48), door)).toEqual({ credit: 148.8, shelf: 48 });
      expect(await w.takeBack(pcs(1), door)).toEqual({ credit: 0, shelf: 1 }); // asked for a reason
    },
  );

  // the added packs are a line of boxes; the singles' row stores no pack, as one billed before the change does
  it.each([[[98]], [[1, 97]]])(
    "4 singles, then 2 packs of 24 added at the door, the pack cleared, %j back: the bill, no question",
    async (parts) => {
      const w = await worlds.world({ ...A, reading: "piece" });
      const where = { tenantId: w.tenantId };
      await w.p.product.updateMany({ where, data: { trackedCategoryId: null } });
      await w.generate(4);
      await w.repack();
      await w.atDoor("ADD_ITEM", 2);
      await w.p.routeRunStop.updateMany({ where, data: { status: "COMPLETED" } });
      await w.deliver();
      await w.setPack(null, "piece");
      await w.p.invoiceItem.updateMany({
        where: { ...where, boxes: null },
        data: { unitsPerBox: null },
      });
      let back = 0;
      for (const pieces of parts) back += (await w.takeBack({ boxes: 0, pieces })).credit;
      expect(back).toBeCloseTo(Number((await w.invoice()).total), 2);
    },
  );

  // two standing orders merged: one line of singles, one of packs, both a bare quantity
  it.each(
    [false, true].flatMap((taxed) =>
      (["before", "after", "before, saved again"] as const).flatMap((billed) =>
        ([undefined, "driver"] as const).flatMap((door) =>
          [[98], [4, 40, 54]].map((parts) => [taxed, billed, door, parts] as const),
        ),
      ),
    ),
  )(
    "4 singles and 2 packs of 24 merged (taxed %s), billed %s the pack was cleared (%s), %j back: the bill, no question",
    async (taxed, billed, door, parts) => {
      const w = await worlds.world({ ...A, reading: "piece" });
      const where = { tenantId: w.tenantId };
      if (!taxed) await w.p.product.updateMany({ where, data: { trackedCategoryId: null } });
      const standing = async (qty: number) => {
        await w.generate(qty);
        await w.p.order.updateMany({ where, data: { status: "PENDING" } });
      };
      await standing(4);
      await w.repack();
      await standing(2);
      await w.merge();
      if (billed === "after") await w.setPack(null, "piece");
      await w.deliver();
      if (billed !== "after") await w.setPack(null, "piece");
      if (billed === "before, saved again")
        await w.p.invoiceItem.updateMany({ where, data: { productCategoryLabel: "Acme" } });
      const pcs = (pieces: number) => ({ boxes: 0, pieces });
      const total = Number((await w.invoice()).total);
      expect(total).toBe(taxed ? 35.2 : 30);
      let back = 0;
      for (const n of parts) back += (await w.takeBack(pcs(n), door)).credit; // 46 more than were sold
      expect(back).toBeCloseTo(total, 2);
      expect(await w.takeBack(pcs(24), door)).toEqual({ credit: 0, shelf: 24 });
    },
  );

  describe("4 singles, a pack of 24, the pack cleared: '1 box' from a form opened before", () => {
    const box = { boxes: 1, pieces: 0 };
    const sale = async (billed: "end" | "late" | "between") => {
      const w = await worlds.world({ ...A, reading: "piece" });
      const where = { tenantId: w.tenantId };
      await w.p.product.updateMany({ where, data: { trackedCategoryId: null } });
      await w.generate(4);
      if (billed === "between") await w.deliver();
      await w.repack();
      if (billed === "late") await w.bill();
      await w.deliver();
      await w.setPack(null, "piece");
      return w;
    };

    it.each([
      ["end", undefined],
      ["late", undefined],
      ["end", "driver"],
      ["end", "credit-memo"],
    ] as const)("billed %s (%s): one single, then 3, no fifth", async (billed, door) => {
      const w = await sale(billed);
      expect(await w.takeBack(box, door)).toEqual({ credit: 5, shelf: 1 }); // was refused: pack size unknown
      for (let i = 0; i < 3; i++) await w.goodsBack();
      const back = await w.p.return.findMany({ where: { tenantId: w.tenantId } });
      expect(back.reduce((sum, r) => sum + Number(r.refundAmount), 0)).toBe(20);
      expect(await w.p.product.findUnique({ where: { id: w.product.id } })).toMatchObject({
        currentStock: w.product.currentStock,
      });
      await expect(w.goodsBack()).rejects.toThrow("Already returned: 4 of 4");
    });

    it("its bill row stores no pack: refused, as on master", async () => {
      const w = await sale("between");
      await expect(w.takeBack(box)).rejects.toThrow("pack size is unknown");
    });
  });

  describe("4 packs of 24 on two invoices, all back, then one more", () => {
    const pcs = (pieces: number) => ({ boxes: 0, pieces });
    type State = "VOID" | "WRITTEN_OFF" | null;
    async function allBack(taxed: boolean, status: State, which: number, now: number | null) {
      const w = await worlds.world(B);
      const { id } = w.product;
      if (!taxed) await w.p.product.update({ where: { id }, data: { trackedCategoryId: null } });
      await w.generate(4);
      await w.billPart(2);
      await w.billPart(2);
      await w.deliver();
      const bills = await w.invoices();
      const sent = { principal: w.admin } as any;
      for (const i of bills) await w.run(() => w.h.invoicesService.send(i.id, sent));
      const { id: bill } = bills[which];
      if (status) await w.p.invoice.update({ where: { id: bill }, data: { status } });
      await w.setPack(now, "piece");
      const live = 144 * (now || !status ? 1 : 0.5) + (taxed ? (status ? 4.8 : 9.6) : 0);
      expect(await w.takeBack(pcs(96))).toEqual({ credit: live, shelf: 96 });
      return w;
    }

    const cases = [true, false].flatMap((taxed) =>
      [
        ["VOID", 0],
        ["VOID", 1],
        ["WRITTEN_OFF", 0],
        ["WRITTEN_OFF", 1],
        [null, 0],
      ].map(([status, which]) => [taxed, status, which] as [boolean, State, number]),
    );
    it.each(cases)(
      "the pack cleared, taxed %s, %s %i: saved at 0.00, no question, at every door",
      async (...sale) => {
        for (const door of [undefined, "credit-memo", "driver"] as const) {
          const w = await allBack(...sale, null);
          expect(await w.takeBack(pcs(24), door)).toEqual({ credit: 0, shelf: 24 }); // asked for a reason
        }
      },
    );

    it.each([
      ["VOID", [2, 2]],
      ["WRITTEN_OFF", [2, 2]],
      ["VOID", [2, 1, 1]],
    ] as const)(
      "Create Return, the older bill %s, billed %j: packs 3 and 4 back at 0.00, on the shelf",
      async (status, parts) => {
        for (const role of ["TENANT_ADMIN", "DRIVER"]) {
          const w = await worlds.world(B);
          await w.generate(4);
          for (const qty of parts) await w.billPart(qty);
          await w.deliver();
          await w.setPack(null, "piece");
          const where = { tenantId: w.tenantId };
          await w.p.invoice.updateMany({ where, data: { status: "SENT" } });
          await w.p.invoice.update({ where: { id: (await w.invoice()).id }, data: { status } });
          for (let i = 0; i < 4; i++) await w.goodsBack(role);
          expect(await w.refunds()).toEqual([38.4, 38.4, 0, 0]); // the last two were refused
          expect(await w.p.product.findUnique({ where: { id: w.product.id } })).toMatchObject({
            currentStock: w.product.currentStock,
          });
        }
      },
    );

    it.each(cases)("a pack of 12, taxed %s, %s %i: asks, as before", async (...sale) => {
      const w = await allBack(...sale, 12);
      await expect(w.takeBack(pcs(24))).rejects.toMatchObject({
        response: { code: "INLINE_RETURN_ALREADY_RETURNED_REASON_REQUIRED" },
      });
    });
  });

  // 4 singles at 5.00, one credited. The list writes the order's line again: until it is saved the bill row names no line.
  describe.each([
    [null, "piece", 1], // W-3008 alone: the one back counts 0.042
    [null, "box", 24],
    [1, "piece", 1],
    [1, "box", 24], // W-3008 alone: it counts 24, so a list of 3 is refused
  ] as const)(
    "the invoice row stored %s, then a pack of 24 (%s), a whole list saved",
    (stored, reading, one) => {
      it.each(["customer", "driver"])(
        "%s: 0.5 refused, 3 saved, then 5.00 each and two left",
        async (who) => {
          const w = await worlds.world({ ...A, reading });
          await w.p.product.update({
            where: { id: w.product.id },
            data: { trackedCategoryId: null },
          });
          await w.generate(4);
          await w.bill();
          const { id } = (await w.invoice()).items[0];
          await w.p.invoiceItem.update({ where: { id }, data: { unitsPerBox: stored } });
          await w.repack();
          const line = await w.line();
          const item = {
            tenantId: w.tenantId,
            productId: w.product.id,
            qty: one,
            subtotal: 5,
            sourceOrderId: line.orderId,
            sourceOrderItemId: line.id,
            sourceInvoiceItemId: id,
          };
          const head = { orderId: line.orderId, customerId: w.customer.id, kind: "INLINE" };
          const done = { reason: "DAMAGED", status: "REFUNDED", returnNumber: `RTN-${w.tenantId}` };
          await w.p.return.create({
            data: { tenantId: w.tenantId, ...head, ...done, items: { create: [item] } } as any,
          });
          const driver = who === "driver" && (await w.atStop()).driver;
          // The customer's page names the line; a driver's list names none.
          const list = (qty: number) =>
            driver
              ? w.update({ replaceAll: true, items: [{ productId: w.product.id, qty }] }, driver)
              : w.update(
                  {
                    namesLines: true,
                    items: [{ orderItemId: line.id, productId: w.product.id, qty }],
                  },
                  w.buyer,
                  { buyerLineIds: true },
                );
          const credited = { qty: 1, amount: 5, items: 0 };
          const refused = { response: { code: "ORDER_EDIT_BELOW_CREDIT", credited } };
          const { creditByLine } = await creditByLineOf(w.p, (await w.invoice()).id, [id]);
          expect(creditByLine).toEqual({ [id]: credited }); // what an edit of the invoice reads
          await expect(list(0.5)).rejects.toMatchObject(refused);
          await list(3);
          const offRun = { routeRunId: null, routeRunStopId: null };
          await w.p.order.update({ where: { id: line.orderId }, data: offRun });
          await w.deliver();
          await w.send();
          expect(Number((await w.invoice()).total)).toBe(15);
          const back = { boxes: 0, pieces: one };
          for (let n = 0; n < 2; n++)
            expect(await w.takeBack(back)).toEqual({ credit: 5, shelf: one });
          // master read the saved row as 96 pieces and took a fourth for 0.21
          if (one === 1) expect(await w.takeBack(back)).toEqual({ credit: 0, shelf: 1 });
          else await expect(w.takeBack(back)).rejects.toThrow();
        },
      );
    },
  );

  it.each([
    [2, 0.1, "piece", 2], // [48]
    [4, 0.1, "piece", 4], // [96]
    [2, 0, "piece", 2],
    [4, 0, "piece", 4],
    [2, 0.1, "box", 48],
    [4, 0, "box", 96],
  ] as const)(
    "%i singles billed with %f tax each, then a pack of 24 (%s): up to %i are offered to credit",
    async (qty, tax, reading, offered) => {
      const w = await worlds.world({ ...A, reading });
      const none = { trackedCategoryId: null };
      if (!tax) await w.p.product.update({ where: { id: w.product.id }, data: none });
      await w.sent(qty);
      await w.repack();
      expect(await w.leftToCredit(offered)).toEqual([offered]);
    },
  );

  describe("three boxes back after two were bought: the third at the 36.00 one box was billed for", () => {
    // R-4700: the extra box took its price per piece from the stored pack [508.80; 504.00; 936.00; 144.00]
    it.each([
      ["cleared, then 12 as boxes", 288, "before", 2.4],
      ["cleared, then 12 as boxes", 288, "before", 0],
      ["cleared, then 12 as boxes", 288, "after", 2.4],
      ["cleared, then 12 as boxes", 288, "after", 0],
      ["24 to 12 as pieces", 24, "before", 2.4],
      ["24 to 12 as pieces", 24, "before", 0],
      ["24 to 12 as pieces", 24, "after", 2.4],
      ["24 to 12 as pieces", 24, "after", 0],
    ] as const)("%s (%i a box), billed %s the change, tax %f", async (_name, box, billed, tax) => {
      const w = await worlds.world(B);
      const none = { trackedCategoryId: null };
      if (!tax) await w.p.product.update({ where: { id: w.product.id }, data: none });
      if (billed === "before") await w.sent(2);
      else await w.generate(2);
      if (box === 288) await w.setPack(null, "piece");
      await w.setPack(12, box === 288 ? "box" : "piece");
      if (billed === "after") {
        await w.deliver();
        await w.send();
      }
      expect(Number((await w.invoice()).total)).toBe(72 + 2 * tax);
      const back = { boxes: 0, pieces: 3 * box };
      expect(await w.takeBack(back)).toEqual({ credit: 108 + 2 * tax, shelf: 3 * box });
    });
  });

  it("24 to 12, one more case on the invoice: judged at the 72.20 this page billed, stored 76.80", async () => {
    const w = await worlds.world({ ...B, to: 12, reading: "piece" });
    await w.invoiceAlone();
    await w.send();
    await w.repack();
    await w.limit(72.1);
    const refused = { response: { code: "CREDIT_LIMIT_REFUSED" } };
    await expect(w.editInvoice({ qty: 2 })).rejects.toMatchObject(refused);
    await w.limit(72.3);
    await w.editInvoice({ qty: 2 });
    expect(await w.figures()).toMatchObject({ invTotal: 76.8 });
  });

  it("credit limit 91, a bulk price that puts one invoice right and raises the next: both saved", async () => {
    const w = await worlds.world(B);
    const other = await w.newProduct(null, 10);
    await w.invoiceAlone();
    await w.send();
    await w.invoiceAlone();
    const where = { tenantId: w.tenantId };
    const src = await w.p.invoice.findFirstOrThrow({
      where: { ...where, status: "DRAFT" },
      include: { items: true },
    });
    const line = await w.p.invoiceItem.create({
      data: {
        ...where,
        invoiceId: src.id,
        productId: other.id,
        description: "Acme two",
        qty: 1,
        unitPrice: 10,
        taxRate: 0,
        subtotal: 10,
      },
    });
    const data = { subtotal: 46, total: 48.4, status: "SENT" as const };
    await w.p.invoice.update({ where: { id: src.id }, data });
    await w.repack();
    const totals = async () => (await w.invoices()).map((i) => Number(i.total));
    const bulk = () =>
      w.run(() =>
        w.h.invoicesService.applyPriceAdjustment(src.id, {
          items: [
            { itemId: src.items[0].id, newUnitPrice: 37 },
            { itemId: line.id, newUnitPrice: 15 },
          ],
          scope: "ALL_CUSTOMER_SINCE",
          sinceDate: "2020-01-01",
        } as any),
      );
    await w.limit(90); // the real raise doesn't fit: refused as on master, nothing written
    const refused = { response: { code: "CREDIT_LIMIT_REFUSED" } };
    await expect(bulk()).rejects.toMatchObject(refused);
    expect(await totals()).toEqual([38.4, 48.4]);
    await w.limit(91);
    await bulk();
    expect(await totals()).toEqual([39.4, 54.4]);
  });

  it("credit limit 73, one bulk price over two invoices: both 39.40 [37.10]", async () => {
    const w = await worlds.world(B);
    await w.invoiceAlone();
    await w.send();
    await w.invoiceAlone();
    const { tenantId } = w;
    await w.p.invoice.updateMany({ where: { tenantId }, data: { status: "SENT" } });
    await w.repack();
    await w.limit(73);
    await w.bulkPrice(37);
    expect((await w.invoices()).map((i) => Number(i.total))).toEqual([39.4, 39.4]);
  });
});
