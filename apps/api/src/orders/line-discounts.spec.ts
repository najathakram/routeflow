import { attachToShare, billShare, keepsDiscount, orderLineDiscount } from "./line-discounts";

/** W-3647: 10 x 20.00 less 10.00, and the bills of it. */
const money = { boxes: null, pieces: null, unitsPerBox: null, promoFreeUnits: null };
const bill = (qty: number, discount: number, lineDiscount?: number, status = "DRAFT") => ({
  ...{ ...money, qty, unitPrice: 20, subtotal: qty * 20 - discount, discount, lineDiscount },
  ...{ invoiceId: `of ${qty}`, invoice: { status } },
});
const line = (lineDiscount: number | null, ...invoiceItems: Array<ReturnType<typeof bill>>) => ({
  ...{ ...money, qty: 10, unitPrice: 20, subtotal: 190, lineDiscount, invoiceItems },
});

describe("the discount of an order line", () => {
  it.each([
    ["stored", line(10), 10],
    ["stored as none", { ...line(0), subtotal: 200 }, 0],
    ["old, its one bill has it", line(null, bill(10, 10)), 10],
    ["on two live bills: none, as before W-3647 (W-3856)", line(null, bill(6, 6), bill(4, 4)), 0],
    [
      "old, on a live and a void part: none, as before",
      line(null, bill(6, 6), bill(4, 4, undefined, "VOID")),
      0,
    ],
    ["old, a part bill has its share: none, as before", line(null, bill(6, 6)), 0],
    [
      "old, only a void bill has it: none, as before",
      line(null, bill(10, 10, undefined, "VOID")),
      0,
    ],
    ["old, its bill recorded none", line(null, bill(10, 0)), 0],
    ["old, and its amount lacks nothing", { ...line(null, bill(10, 10)), subtotal: 200 }, 0],
    ["old, never billed", line(null), 0],
  ])("%s", (_name, held, discount) => expect(orderLineDiscount(held)).toBe(discount));
});

/** A bill with a free unit on it. */
const FREE_BILL = (qty: number) => ({ ...bill(qty, 10, 10), promoFreeUnits: 1 }) as never;

describe("the one question: does the line keep its discount?", () => {
  it.each([
    ["no bill", line(10), true],
    ["one bill of all of it", line(10, bill(10, 10, 10)), true],
    ["one bill of a part", line(10, bill(6, 6, 6)), false],
    ["one bill of more than it has now", line(10, bill(12, 10, 10)), false],
    ["two bills", line(10, bill(6, 6, 6), bill(4, 4, 4)), false],
    ["one bill of all of it, voided", line(10, bill(10, 10, 10, "VOID")), false],
    ["the same, and billed again", line(10, bill(10, 0, 0, "VOID"), bill(10, 10, 10)), false],
    ["a free unit on it, no bill (W-3856)", { ...line(10), promoFreeUnits: 1 }, true],
    ["a free unit, one bill of all of it", { ...line(10, FREE_BILL(10)), promoFreeUnits: 1 }, true],
    ["a free unit, one bill of a part", { ...line(10, FREE_BILL(6)), promoFreeUnits: 1 }, false],
    [
      "a free unit, two bills",
      { ...line(10, FREE_BILL(6), FREE_BILL(4)), promoFreeUnits: 1 },
      false,
    ],
  ])("%s", (_name, held, keeps) => expect(keepsDiscount(held as never)).toBe(keeps));
});

describe("one bill of it", () => {
  const VOID = bill(10, 10, 10, "VOID");
  const grown = { ...line(10, bill(10, 10, 10)), qty: 12, subtotal: 230 };
  const of10 = { invoiceId: "of 10" };
  it.each([
    ["all of it", line(10), 10, {}, 190, 10],
    ["all of it, made again", line(10, bill(10, 10, 10)), 10, of10, 190, 10],
    ["6 of 10: as before", line(10), 6, {}, 114, null],
    ["6 of 10 after a short delivery: as before", line(10, bill(10, 10, 10)), 6, of10, 114, null],
    ["all of it after a void one: as before", line(10, VOID), 10, {}, 190, null],
    ["4 of 10 after a void one: as before", line(10, VOID), 4, {}, 76, null],
    ["the 2 a line grew by", grown, 2, { priorBilledQty: 10 }, 40, null],
    ["the bill beside them, made again", grown, 10, of10, 190, 10],
    ["a line without one", { ...line(0), subtotal: 200 }, 10, {}, 200, 0],
  ])("%s", (_name, li, qty, opts, subtotal, lineDiscount) => {
    const { goods, less } = billShare(li, qty, opts);
    expect(less((goods * qty) / Number(li.qty))).toMatchObject({ subtotal, lineDiscount });
  });

  it("the Split window hears what the next bill has its part of, for the grown line only", async () => {
    const stored = { ...grown, id: "g", invoicedQty: 10 };
    const db = { orderItem: { findMany: async () => [stored] } };
    const lines: any[] = [
      { id: "g", qty: 12, invoicedQty: 10 },
      { id: "p", qty: 10, invoicedQty: 6 },
      { id: "n", qty: 10, invoicedQty: 0 },
    ];
    await attachToShare(db, lines);
    expect(lines.map((l) => l.toShare)).toEqual([240, undefined, undefined]);
  });
});
