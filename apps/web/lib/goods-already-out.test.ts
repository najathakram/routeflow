import type { OrderGoodsOut } from "@routeflow/types";
import { goodsOutNotes, goodsOutWords, type EditedLine } from "./goods-already-out";

const goods = (over: Partial<OrderGoodsOut> = {}): OrderGoodsOut => ({
  ...{ productId: "p1", asked: 0, booked: 144, out: 144, kept: 144, back: 0, packed: false },
  ...over,
});
const row = (id: string, pieces?: number, productId = "p1"): EditedLine => ({
  ...{ key: id, id, productId, name: "Acme Cola", pieces },
});
const L144 = { id: "a", productId: "p1", qty: 144 };

describe("goodsOutNotes (W-3158)", () => {
  it.each<[string, OrderGoodsOut, object[], EditedLine[], [number, number] | undefined]>([
    ["taken off before, 48 added", goods(), [], [row("n", 48)], [48, 48]],
    ["taken off and 48 added in one edit", goods({ asked: 144 }), [L144], [row("n", 48)], [48, 48]],
    ["200 added: 144 of them", goods(), [], [row("n", 200)], [200, 144]],
    [
      "48 beside a line that stays",
      goods({ asked: 144 }),
      [L144],
      [row("a"), row("n", 48)],
      undefined,
    ],
    ["the same line raised in place", goods({ asked: 144 }), [L144], [row("a", 200)], undefined],
    [
      "order page: a counted line off and 48 added puts 96 back, nothing is used again",
      goods({ asked: 144, back: 144 }),
      [L144],
      [row("n", 48)],
      undefined,
    ],
    ["a cut only", goods({ asked: 144 }), [L144], [row("a", 48)], undefined],
    [
      "the line swapped to this product",
      goods(),
      [{ ...L144, productId: "p2" }],
      [row("a", 48)],
      [48, 48],
    ],
    ["another product", goods(), [], [row("n", 48, "p2")], undefined],
  ])("%s", (_name, g, stored, lines, want) => {
    const [note] = goodsOutNotes([g], stored as never, lines);
    expect(note && [note.raise, note.used]).toEqual(want);
  });

  it("an invoice that bills part of the order line: the rest of the line stays counted", () => {
    // 144 on the order, 60 of them on this invoice; its row goes and 48 come
    const [note] = goodsOutNotes([goods({ asked: 144 })], [{ ...L144, qty: 60 }], [row("n", 48)]);
    expect([note!.raise, note!.used]).toEqual([48, 48]);
    // 84 stay billed elsewhere, so 100 more need 40 from the shelf
    const [more] = goodsOutNotes([goods({ asked: 144 })], [{ ...L144, qty: 60 }], [row("n", 100)]);
    expect([more!.raise, more!.used]).toEqual([100, 60]);
  });

  it("a visit left 100 of 144, taken off a sent invoice and 120 added: 44 come back, 76 are used again", () => {
    const [note] = goodsOutNotes([goods({ asked: 144, back: 44 })], [L144], [row("n", 120)]);
    expect(note).toMatchObject({ raise: 120, used: 76, left: 0 });
    expect(goodsOutWords(note!, 856, true)).toMatch(
      /and 76 of these 120 count as part of them\. Stock stays at 856\. If all 120 are more, lower the stock count by 76 /,
    );
  });

  it("stands on the last raised row, once", () => {
    const notes = goodsOutNotes([goods()], [], [row("n1", 20), row("n2", 28)]);
    expect(notes).toMatchObject([{ key: "n2", raise: 48, used: 48 }]);
  });
});

describe("goodsOutWords", () => {
  const words = (added: number, stock?: number, mayCount = true, packed = false) =>
    goodsOutWords(goodsOutNotes([goods({ packed })], [], [row("n", added)])[0]!, stock, mayCount);

  it("all of them, with the stock figure", () => {
    expect(words(48, 856)).toBe(
      "144 already left your stock for this order, and these 48 count as part of them. Stock stays at 856. If these are 48 more, lower the stock count by 48 after you save.",
    );
  });
  it("part of them", () => {
    expect(words(200, 856)).toBe(
      "144 already left your stock for this order, and 144 of these 200 count as part of them. Stock goes to 800. If all 200 are more, lower the stock count by 144 after you save.",
    );
  });
  it("no right to read stock, none to count it", () => {
    expect(words(48, undefined, false)).toBe(
      "144 already left your stock for this order, and these 48 count as part of them. If these are 48 more, ask an admin to lower the stock count by 48 after you save.",
    );
  });
  it("a product sold in packs says its base word", () => {
    expect(words(48, 856, true, true)).toMatch(/^144 pieces already left your stock/);
  });
});
