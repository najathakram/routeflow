/**
 * W-3068 (real Postgres, throwaway `qa-w3068-*` tenants): a tax per piece follows the pack the line was SOLD in, after its
 * product's pack changed. A single at 5.00 (0.10) stays 0.10 when the product becomes a pack of 24; a pack of 24 (2.40) stays
 * 2.40 when it becomes a single. Every pack changes through the real product form. Order doors here; invoice doors in
 * ../invoices/tax-sold-size-invoice.db.spec.ts. A number in brackets is what master stored on the same steps.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({ NotificationsService: jest.fn() }));

import { describeDb } from "../common/testing/db-spec";
import { OrdersController } from "./orders.controller";
import {
  A,
  A_BOXES,
  B,
  buildSoldPackWorlds,
  type Sold,
  type SoldPackWorld,
} from "./testing/sold-pack-world.db.spec";

type World = SoldPackWorld;
const cents = (n: number) => Math.round(n * 100) / 100;

describeDb("W-3068: a tax per piece follows the pack the line was sold in", () => {
  let worlds: Awaited<ReturnType<typeof buildSoldPackWorlds>>;
  beforeAll(async () => {
    worlds = await buildSoldPackWorlds("tax-sold-size.db.spec.ts");
  }, 120_000);
  afterAll(() => worlds?.cleanup(), 120_000);

  /** Two more saves with nothing changed: no figure and no state report row moves. */
  async function settled(w: World, want: Record<string, unknown>) {
    expect(await w.figures()).toMatchObject(want);
    const before = [await w.figures(), await w.ledgerRows()];
    await w.plainSave();
    await w.plainSave();
    expect([await w.figures(), await w.ledgerRows()]).toEqual(before);
  }
  const right = (s: Sold, qty: number, price = s.price) => {
    const pieces = qty * (s.from ?? 1);
    const tax = cents(pieces * 0.1);
    const total = cents(qty * price + tax);
    return { tax, total, invTax: tax, invTotal: total, pieces, reported: tax };
  };

  const SALES: Array<[string, Sold]> = [
    ["A: a single, now a pack of 24", A],
    ["A counted as boxes", A_BOXES],
    ["B: a standing order's pack of 24, now a single", B],
  ];
  const PAID: Array<[string, (w: World) => Promise<void>]> = [
    ["sent", async () => undefined],
    ["1.00 paid", (w) => w.pay(1)],
    ["paid in full", (w) => w.pay()],
  ];

  describe.each(SALES)("%s", (_n, sold) => {
    describe.each(PAID)("%s", (paid, settle) => {
      const full = paid === "paid in full";
      it.each<[string, (w: World) => Promise<unknown>, number, number]>([
        ["nothing changed [A 7.40, B 36.10, B paid: refused]", (w) => w.plainSave(), 1, 0],
        ["price + 1", (w) => w.edit({ unitPrice: sold.price + 1, overrideReason: "x" }), 1, 1],
        ["quantity 2 [A 14.80, B 72.20]", (w) => w.edit({ qty: 2 }), 2, 0],
      ])("%s", async (_a, act, qty, up) => {
        const w = await worlds.world(sold);
        await w.sent();
        await settle(w);
        await w.repack();
        await act(w);
        const state = paid === "sent" ? "SENT" : full && qty === 1 && !up ? "PAID" : "PARTIAL";
        await settled(w, { ...right(sold, qty, sold.price + up), state });
      });
    });

    it("the whole list saved again, quantity 2", async () => {
      const w = await worlds.world(sold);
      await w.pending(right(sold, 1).tax);
      await w.repack();
      await w.update({
        replaceAll: true,
        items: [{ productId: w.product.id, qty: 2, unitPrice: sold.price }],
      });
      await settled(w, { tax: right(sold, 2).tax });
    });

    it("the buyer's list, quantity 2", async () => {
      const w = await worlds.world(sold);
      await w.pending(right(sold, 1).tax);
      await w.repack();
      const items = [{ productId: w.product.id, qty: 2 }];
      await w.update({ items }, w.buyer, { buyerLineIds: true });
      await settled(w, { tax: right(sold, 2).tax });
    });

    it("at the door, quantity 2", async () => {
      const w = await worlds.world(sold);
      await w.pending(right(sold, 1).tax);
      await w.repack();
      await w.atDoor("CHANGE_QTY", 2);
      await settled(w, { tax: right(sold, 2).tax });
    });

    it("a second one at the door beside the first [A 4.80, B 0.20]", async () => {
      const w = await worlds.world(sold);
      await w.pending(right(sold, 1).tax);
      await w.repack();
      await w.atDoor("ADD_ITEM", 1);
      await settled(w, { tax: 2.5 });
    });

    it.each(["admin", "buyer"] as const)("%s orders one more into the open order", async (who) => {
      const w = await worlds.world(sold);
      await w.pending(right(sold, 1).tax);
      await w.repack();
      const none: any = {};
      const door = new OrdersController(w.h.orders, none, none, none, none);
      const box = who === "admin" && sold.to ? { qty: 24, boxes: 1, pieces: 0 } : { qty: 1 }; // staff's bare 1 is a piece
      const items = [{ productId: w.product.id, ...box }];
      const staff = { customerId: w.customer.id, mergeChoice: "merge" };
      await w.run(() => door.create({ items, ...(who === "admin" && staff) } as any, w[who]));
      expect(await w.orders()).toHaveLength(1);
      await settled(w, { tax: 2.5 });
    });

    it("an old and a new order merged, then one more [A 4.80, B 0.20]", async () => {
      const w = await worlds.world(sold);
      await w.pending(right(sold, 1).tax);
      await w.repack();
      await w.pending(sold.from ? 0.1 : 2.4);
      await w.merge();
      await settled(w, { tax: 2.5, total: sold.price * 2 + 2.5 });
      await w.edit({ qty: 2 });
      await settled(w, { tax: cents(2.5 + right(sold, 1).tax) });
    });

    it.each(["memo", "return", "PENDING payment", "DRAFT payment"])(
      "still saves beside a %s",
      async (what) => {
        const w = await worlds.world(sold);
        await w.sent(2);
        const { tax } = right(sold, 1);
        if (what === "memo") await w.memo(sold.price + tax);
        else if (what === "return") await w.goodsBack();
        else await w.pay(cents(2 * (sold.price + tax)), what.split(" ")[0]);
        await w.repack();
        await w.plainSave();
        const { pieces, reported, ...money } = right(sold, 2);
        // The state report has the return's one taken off.
        const back = what === "return" ? 2 : 1;
        await settled(w, { ...money, pieces: pieces / back, reported: reported / back });
      },
    );
  });

  it("B from a buyer's added product: paid, nothing changed [37.20], then quantity 2", async () => {
    const w = await worlds.world(B);
    const other = await w.newProduct(null, 1);
    await w.pending(0.1, 1, { productId: other.id, unitPrice: 1, subtotal: 1 });
    const items = [
      { productId: other.id, qty: 1 },
      { productId: w.product.id, qty: 1 },
    ];
    await w.update({ items }, w.buyer, { buyerLineIds: true });
    const line = (await w.order()).lineItems.find((l) => l.productId === w.product.id)!;
    expect([Number(line.qty), line.boxes, Number(line.categoryTaxAmount)]).toEqual([1, null, 2.4]);
    await w.deliver();
    await w.send();
    await w.pay();
    await w.repack();
    await w.update({ items: [{ id: line.id, notes: "x" }] });
    expect(await w.figures()).toMatchObject({ tax: 2.5, total: 39.5, state: "PAID", pieces: 25 });
    await w.update({ items: [{ id: line.id, qty: 2 }] });
    await settled(w, { tax: 4.9, total: 77.9, invTotal: 77.9, state: "PARTIAL", pieces: 49 });
  });

  it("a pack typed on the web form (24, 1 box) stays right", async () => {
    const w = await worlds.world(B);
    const split = { qty: 24, boxes: 1, pieces: 0, unitsPerBox: 24, subtotal: 36 };
    await w.pending(2.4, 1, split);
    await w.deliver();
    await w.send();
    await w.repack();
    await w.edit({ boxes: 2, pieces: 0 });
    await settled(w, { tax: 4.8, total: 76.8, invTotal: 76.8, pieces: 48 });
  });

  it("2 packs of 12, billed at 24 on a draft, the pack cleared, the draft edited: 2.40 [4.80]", async () => {
    const w = await worlds.world({ from: 12, to: 24, reading: "piece", price: 10 });
    await w.generate(2);
    await w.setPack(24, "piece");
    await w.deliver();
    await w.setPack(null);
    await w.editInvoice({ unitPrice: 11 });
    await w.plainSave();
    await settled(w, { tax: 2.4, invTax: 2.4, pieces: 24 });
  });

  describe("more than one change", () => {
    it.each<[string, Sold, Array<[number | null, string?]>]>([
      [
        "1, 24 as pieces, 12",
        A,
        [
          [24, "piece"],
          [12, "piece"],
        ],
      ],
      [
        "1, 24 as boxes, 12",
        A,
        [
          [24, "box"],
          [12, "piece"],
        ],
      ],
      ["there and back: 1, 24, 1", A, [[24, "box"], [null]]],
      ["there and back: 24, 1, 24", B, [[null], [24, "piece"]]],
    ])("%s", async (_n, sold, changes) => {
      const w = await worlds.world(sold);
      await w.sent();
      for (const [to, reading] of changes) await w.setPack(to, reading);
      await w.plainSave();
      await settled(w, right(sold, 1));
      await w.edit({ qty: 2 });
      await settled(w, right(sold, 2));
    });
  });

  describe("no recorded change", () => {
    it.each([A, B])("an untouched line keeps its tax (pack was %j)", async (sold) => {
      const w = await worlds.world(sold);
      await w.sent();
      await w.repack();
      await w.p.auditLog.deleteMany({ where: { entityId: w.product.id } });
      await w.plainSave();
      const { pieces: _p, ...money } = right(sold, 1);
      await settled(w, money); // the state report has no size to read: today's pack, a named limit
      await w.edit({ qty: 2 });
      await settled(w, { tax: sold.to ? 4.8 : 0.2 }); // touched: today's pack, as on master (amendment 1)
    });

    it.each([A, B])(
      "a line only the merged-away order had keeps its tax (pack was %j)",
      async (sold) => {
        const w = await worlds.world(sold);
        await w.pending(right(sold, 1).tax);
        await w.repack();
        await w.p.auditLog.deleteMany({ where: { entityId: w.product.id } });
        const other = await w.newProduct(null, 5);
        const bare = { productId: other.id, trackedCategoryId: null, categoryTaxType: null };
        await w.pending(0, 1, { ...bare, categoryTaxRate: null });
        await w.merge();
        await settled(w, { tax: right(sold, 1).tax });
      },
    );
  });

  describe("a line stored with too much still saves beside what was paid, and its tax does not grow", () => {
    it.each(["PAID", "PENDING", "DRAFT", "memo"])(
      "2.40 on goods of 1.00, %s, quantity 2: 4.40 [6.80]",
      async (st) => {
        const w = await worlds.world({ ...A, price: 1 });
        await w.sent();
        await w.repack();
        await w.storeTax(2.4);
        await (st === "memo" ? w.memo(3) : w.pay(3.4, st));
        await w.edit({ qty: 2 });
        await settled(w, { tax: 2.4, total: 4.4, invTotal: 4.4 });
      },
    );
  });

  describe("a line stored wrong, touched (amendment 1): the right tax, or its own when that is more", () => {
    const TO_12: Sold = { ...B, to: 12, reading: "piece" };
    const cut = (s: Sold) => (w: World) => w.edit({ unitPrice: s.price - 1, overrideReason: "x" });
    const two = () => (w: World) => w.edit({ qty: 2 });
    /** [case, sold, put back, stored tax, payment, act, tax after, total after] */
    it.each<
      [string, Sold, boolean, number, string, (w: World) => Promise<unknown>, number, number]
    >([
      ["too little, put back, paid, price cut [refused]", B, true, 0.1, "PAID", cut(B), 2.4, 37.4],
      ["the same, PENDING [refused]", B, true, 0.1, "PENDING", cut(B), 2.4, 37.4],
      ["the same, DRAFT [refused]", B, true, 0.1, "DRAFT", cut(B), 2.4, 37.4],
      ["too little, now a single, paid, price cut", B, false, 0.1, "PAID", cut(B), 2.4, 37.4],
      ["too much, put back, quantity 2 [4.80]", A, true, 2.4, "", two(), 0.2, 10.2],
      ["24 to 12, too little, paid, price cut", TO_12, false, 1.2, "PAID", cut(B), 2.4, 37.4],
      ["24 to 12, too little, quantity 2 [2.40]", TO_12, false, 1.2, "", two(), 4.8, 76.8],
      ["24 to 12, too much, paid, quantity 2 [9.60]", TO_12, false, 4.8, "PAID", two(), 4.8, 76.8],
    ])("%s", async (_n, sold, back, stored, paid, act, tax, total) => {
      const w = await worlds.world(sold);
      await w.sent();
      await w.repack();
      if (back) await w.setPack(sold.from, sold.from ? "piece" : undefined);
      await w.storeTax(stored);
      if (paid) await w.pay(paid === "PAID" ? undefined : cents(sold.price + stored), paid);
      await w.plainSave();
      expect(await w.figures()).toMatchObject({ tax: stored });
      await act(w);
      await settled(w, { tax, total, invTotal: total });
    });

    /** 2 sold in 24 with 9.60 stored, 4.80 right; then each quantity in turn, or a price cut: the tax after each. */
    it.each<[string, Array<[object, number]>]>([
      ["quantity 4 [19.20]", [[{ qty: 4 }, 9.6]]],
      ["quantity 3 [14.40]", [[{ qty: 3 }, 9.6]]],
      ["a price cut", [[{ unitPrice: 35, overrideReason: "x" }, 9.6]]],
      [
        "4, then 2 again [19.20, 9.60]",
        [
          [{ qty: 4 }, 9.6],
          [{ qty: 2 }, 4.8],
        ],
      ],
      [
        "3, then 2 again [14.40, 9.60]",
        [
          [{ qty: 3 }, 9.6],
          [{ qty: 2 }, 6.4],
        ],
      ],
    ])("24 to 12, too much never grows: %s", async (_n, steps) => {
      const w = await worlds.world(TO_12);
      await w.pending(9.6, 2);
      await w.repack();
      for (const [change, tax] of steps) {
        await w.edit(change);
        await settled(w, { tax });
      }
    });

    it.each([[false], [true]])("bulk price cut, a payment PENDING, put back %s", async (back) => {
      const w = await worlds.world(B);
      await w.sent();
      await w.repack();
      if (back) await w.setPack(24, "piece");
      await w.storeTax(0.1);
      await w.pay(36.1, "PENDING");
      await w.bulkPrice(35);
      await settled(w, { tax: 2.4, invTotal: 37.4 });
    });
    it.each([[false], [true]])("on the invoice, paid, price cut, put back %s", async (back) => {
      const w = await worlds.world(B, true);
      await w.sent();
      await w.repack();
      if (back) await w.setPack(24, "piece");
      await w.storeTax(0.1);
      await w.pay();
      await w.editInvoice({ unitPrice: 35 });
      await settled(w, { tax: 2.4, invTotal: 37.4 });
    });

    it("two lines folded, sold in 24, now 12: one with too little", async () => {
      const w = await worlds.world(TO_12);
      await w.pending(0.1);
      await w.pending(2.4);
      await w.repack();
      await w.merge();
      await settled(w, { tax: 4.8 });
    });
  });

  describe("a fold is a new quantity", () => {
    const rate = { ...A, tax: { rate: 0.035 } };
    it.each<[string, number, number]>([
      ["two at 0.035", 2, 0.07],
      ["five at 0.035", 5, 0.18],
    ])("%s", async (_n, orders, tax) => {
      const w = await worlds.world(rate);
      for (let i = 0; i < orders; i++) await w.pending(0.04);
      await w.merge();
      await settled(w, { tax });
    });

    it("two at 0.035, then the pack changes, then quantity 6", async () => {
      const w = await worlds.world(rate);
      await w.pending(0.04);
      await w.pending(0.04);
      await w.merge();
      await w.repack();
      await w.edit({ qty: 6 });
      await settled(w, { tax: 0.21 });
    });

    it("a line from an exempt time (0.00) and a taxed one", async () => {
      const w = await worlds.world(A);
      await w.pending(0);
      await w.pending(0.1);
      await w.merge();
      await settled(w, { tax: 0.2 });
    });
  });

  it("exempt on: 0.00; off again: the sold size [A 2.40]", async () => {
    const w = await worlds.world(A);
    await w.sent();
    await w.repack();
    const exempt = (isTaxExempt: boolean) =>
      w.p.customer.update({ where: { id: w.customer.id }, data: { isTaxExempt } });
    await exempt(true);
    await w.plainSave();
    expect(await w.figures()).toMatchObject({ tax: 0, total: 5 });
    await exempt(false);
    await w.plainSave();
    await settled(w, right(A, 1));
  });

  it("swapped for a product whose pack changed earlier: a new sale at today's pack", async () => {
    const w = await worlds.world(A);
    const swap = await w.newProduct(null, 7, w.category.id);
    await w.createSale();
    await w.setPack(24, "piece", swap.id);
    await w.edit({ substituteProductId: swap.id });
    await settled(w, { tax: 2.4 });
  });

  describe("other taxes", () => {
    it.each(["PER_VOLUME", "DEPOSIT_PER_CONTAINER"])(
      "%s follows the sold pack",
      async (taxType) => {
        const w = await worlds.world({ ...A, tax: { taxType } });
        await w.sent();
        await w.repack();
        await w.edit({ qty: 2 });
        await settled(w, right(A, 2));
      },
    );

    it("in the price: 0.10 kept [2.40]", async () => {
      const w = await worlds.world({ ...A, tax: { priceIncludesTax: true } });
      await w.sent();
      const { total } = await w.figures();
      await w.repack();
      await w.plainSave();
      await settled(w, { tax: 0.1, total, pieces: 1 });
    });

    it("a percentage: the money as on master, the report's pieces 1 [24]", async () => {
      const w = await worlds.world({ ...A, tax: { taxType: "PERCENT_OF_SALE", rate: 0.1 } });
      await w.sent();
      await w.repack();
      await w.edit({ qty: 2 });
      await settled(w, { tax: 1, total: 11, invTotal: 11, pieces: 2 });
    });
  });

  // A wrong tax put right is no raise by the person who saves: judged at today's pack [master's total], stored right.
  describe.each<[string, Sold]>([
    ["24 to a single", B],
    ["24 to 12", { ...B, to: 12 }],
  ])("credit limit, %s", (_n, sold) => {
    const OVER = { response: { code: "CREDIT_LIMIT_EXCEEDED" } };
    const at = async (limit: number, tax = 2.4) => {
      const w = await worlds.world(sold);
      await w.pending(tax);
      await w.repack();
      await w.limit(limit);
      return w;
    };
    const buyerTwo = (w: World) => {
      const items = [{ productId: w.product.id, qty: 2 }];
      return w.update({ items }, w.buyer, { buyerLineIds: true });
    };

    it.each<[string, (w: World) => Promise<unknown>]>([
      ["the office", (w) => w.edit({ qty: 2 })],
      ["the driver at the door", (w) => w.atDoor("CHANGE_QTY", 2)],
      ["the buyer", buyerTwo],
    ])("quantity 2 by %s: 76.80 [72.20]", async (_who, act) => {
      const w = await at(74.95);
      await act(w);
      expect(await w.figures()).toMatchObject({ tax: 4.8, total: 76.8 });
    });

    // The refusal names the balance the save would leave, not the lower one it is judged on [41.10, two of 24 to 12: 74.40].
    it.each<[string, number, (w: World) => Promise<unknown>]>([
      ["price 41.00", 43.4, (w) => w.edit({ unitPrice: 41, overrideReason: "x" })],
      ["quantity 2", 76.8, (w) => w.edit({ qty: 2 })],
      [
        "another product at 5.00",
        43.4,
        async (w) => w.update({ items: [{ productId: (await w.newProduct(null, 5)).id, qty: 1 }] }),
      ],
    ])("limit 40, %s is refused at %d", async (_what, exposure, act) => {
      const w = await at(40);
      const refused = { response: { ...OVER.response, limit: 40, exposure } };
      await expect(act(w)).rejects.toMatchObject(refused);
      expect(await w.figures()).toMatchObject({ total: 38.4 });
    });

    it("another product at 1.00: 39.40 [37.10]", async () => {
      const w = await at(38.75);
      const other = await w.newProduct(null, 1);
      await w.update({ items: [{ productId: other.id, qty: 1 }] });
      expect(await w.figures()).toMatchObject({ total: 39.4 });
    });

    it("price + 1: 39.40 [37.10], and a real raise is still refused", async () => {
      const w = await at(38.75);
      await w.edit({ unitPrice: 37, overrideReason: "x" });
      await settled(w, { total: 39.4 });
      await expect(w.edit({ qty: 2 })).rejects.toMatchObject(OVER);
    });

    it("limit 37, below even that: price + 1 is no raise [38.40 to 37.10]", async () => {
      const w = await at(37);
      await w.edit({ unitPrice: 37, overrideReason: "x" });
      await settled(w, { total: 39.4 });
    });

    it("price cut by 1.00 on a line stored with 0.10: 37.40 [35.10]", async () => {
      const w = await at(36.75, 0.1);
      await w.edit({ unitPrice: 35, overrideReason: "x" });
      await settled(w, { total: 37.4 });
    });
  });

  it("credit limit 10.25, a single now 24: quantity 2 is judged at its own 10.20 [14.80]", async () => {
    const w = await worlds.world(A);
    await w.pending(0.1);
    await w.repack();
    await w.limit(10.25);
    await w.edit({ qty: 2 });
    await settled(w, { total: 10.2 });
  });
});
