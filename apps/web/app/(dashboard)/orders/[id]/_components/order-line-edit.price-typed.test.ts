import type { OrderItem } from "@/lib/api/orders";
import { buildEditItemFromLine, buildItemUpdates } from "./order-line-edit";

/** W-3965: a special price typed again on an old line: the server can't see it, so the save says it. */
const stored = (over: object = {}) =>
  ({
    id: "li-1",
    productId: "p1",
    product: { id: "p1", name: "Gum", unit: "Box", unitsPerBox: 12 },
    qty: 1,
    unitPrice: 12.6,
    originalPrice: 12,
    priceType: "MANUAL",
    status: "CONFIRMED",
    ...over,
  }) as unknown as OrderItem;
const save = (edit: object, line = stored(), mayPrice = true) =>
  buildItemUpdates([{ ...buildEditItemFromLine(line), ...edit }], [line], mayPrice);
const typed = { priceEdited: true };

describe("the same price typed again", () => {
  it.each([
    ["alone", {}, {}],
    ["with a note", { notes: "ring" }, { notes: "ring" }],
    ["with a reason", { overrideReason: "deal" }, { overrideReason: "deal" }],
  ])("%s: the flag, and no price", (_n, edit, also) => {
    expect(save({ ...typed, ...edit })).toEqual([
      { id: "li-1", action: "UPDATE", priceTyped: true, ...also },
    ]);
  });
  it("with another count: the flag beside the count, and no price", () => {
    const [u] = save({ ...typed, qty: 2 });
    expect(u).toMatchObject({ id: "li-1", qty: 2, priceTyped: true });
    expect(u).not.toHaveProperty("unitPrice");
  });
  it.each([
    ["nobody typed", {}, undefined, true],
    ["no right to change prices", typed, undefined, false],
    [
      "a line sold by a unit",
      typed,
      stored({ unitLabel: "Case", boxes: 1, unitsPerBox: 12 }),
      true,
    ],
    [
      "a line with no product",
      typed,
      stored({ productId: null, product: null, name: "Fee" }),
      true,
    ],
  ])("%s: nothing to save", (_n, edit, line, mayPrice) => {
    expect(save(edit, line, mayPrice)).toEqual([]);
  });
  it("another price: the price itself, no flag", () => {
    const [u] = save({ ...typed, unitPrice: 12.7 });
    expect(u).toMatchObject({ unitPrice: 12.7 });
    expect(u).not.toHaveProperty("priceTyped");
  });
});
