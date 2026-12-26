import { ORDER_AGAIN_STATUSES, orderAgainCartLines } from "./buyer-order-again";

// SA-1101 T: a refused order is a past order like a delivered or cancelled one, read through the shared terminal list.
describe("ORDER_AGAIN_STATUSES", () => {
  it("covers every done order (delivered, refused, cancelled) and a partly delivered one, not an open one", () => {
    expect([...ORDER_AGAIN_STATUSES].sort()).toEqual(
      ["CANCELLED", "DELIVERED", "PARTIALLY_DELIVERED", "REFUSED"].sort(),
    );
    for (const open of ["DRAFT", "PENDING", "CONFIRMED", "OUT_FOR_DELIVERY"]) {
      expect(ORDER_AGAIN_STATUSES).not.toContain(open);
    }
  });
});

// Row 604 review M2: order-cancel marks every line CANCELLED, so a cancelled ORDER must still reorder.
const line = (over: Record<string, unknown> = {}) => ({
  status: "CONFIRMED",
  productId: "p1",
  qty: 6,
  product: { name: "Widget", unit: "each", unitsPerBox: null },
  ...over,
});

describe("orderAgainCartLines", () => {
  it("skips a cancelled line on a live order", () => {
    expect(
      orderAgainCartLines([line({ status: "CANCELLED" }), line({ productId: "p2" })]),
    ).toHaveLength(1);
  });

  it("a CANCELLED order adds its lines (every line is CANCELLED by the cancel)", () => {
    const out = orderAgainCartLines(
      [line({ status: "CANCELLED" }), line({ status: "CANCELLED", productId: "p2" })],
      "CANCELLED",
    );
    expect(out.map((l) => l.productId)).toEqual(["p1", "p2"]);
  });

  it("a CANCELLED order still skips custom lines (no product)", () => {
    const out = orderAgainCartLines(
      [line({ status: "CANCELLED", productId: null, product: null })],
      "CANCELLED",
    );
    expect(out).toEqual([]);
  });
});

// B1409: one product is one line, so a repeated line is folded in pieces and the cart shows one limit line.
describe("orderAgainCartLines folds same-product lines (B1409)", () => {
  it("two lines of one product become one line with the summed pieces, uncapped (the cart clamps it)", () => {
    const out = orderAgainCartLines([line({ qty: 60_000 }), line({ qty: 60_000 })]);
    expect(out).toHaveLength(1);
    expect(out[0].qty).toBe(120_000);
  });

  it("keeps different products apart in first-seen order", () => {
    const out = orderAgainCartLines([
      line({ productId: "a", qty: 1 }),
      line({ productId: "b", qty: 2 }),
      line({ productId: "a", qty: 3 }),
    ]);
    expect(out.map((l) => [l.productId, l.qty])).toEqual([
      ["a", 4],
      ["b", 2],
    ]);
  });

  it("re-derives the box split on a folded boxed line", () => {
    const boxed = { name: "Case widget", unit: "each", unitsPerBox: 12 };
    const out = orderAgainCartLines([
      line({ productId: "c", qty: 12, boxes: 1, pieces: 0, product: boxed }),
      line({ productId: "c", qty: 24, boxes: 2, pieces: 0, product: boxed }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].qty).toBe(36);
    expect(out[0].boxes).toBe(3);
    expect(out[0].pieces).toBe(0);
  });
});

// W-2779: an order line with no boxes, pieces or unit name counts whole boxes, not pieces.
describe("orderAgainCartLines keeps a whole box a box (W-2779)", () => {
  const boxed = { name: "Acme case", unit: "each", unitsPerBox: 10 };
  const sold = (qty: number | string, over: Record<string, unknown> = {}) =>
    line({ qty, product: boxed, ...over });
  const split = (qty: number, boxes: number, pieces: number) => sold(qty, { boxes, pieces });

  it.each([
    ["1 with no split", [sold("1")], 10, 1, 0],
    ["2 with no split", [sold(2)], 20, 2, 0],
    ["13 stored as 1 box + 3", [split(13, 1, 3)], 13, 1, 3],
    ["3 stored as 0 boxes + 3", [split(3, 0, 3)], 3, 0, 3],
    ["whole box then split line", [sold(1), split(13, 1, 3)], 23, 2, 3],
    ["split line then whole box", [split(13, 1, 3), sold(1)], 23, 2, 3],
    ["1.5 with no split", [sold(1.5)], 15, 1, 5],
    ["24 with a unit name", [sold(24, { unitLabel: "Case" })], 24, 2, 4],
  ])("%s", (_, lines, qty, boxes, pieces) => {
    const out = orderAgainCartLines(lines);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ qty, boxes, pieces });
  });

  it("a pack stored on the line wins over a product no longer boxed", () => {
    const [out] = orderAgainCartLines([line({ qty: 2, unitsPerBox: 12 })]);
    expect(out.qty).toBe(24);
    expect(out.boxes).toBeUndefined();
  });

  it("a product no longer boxed keeps the count, with no box split", () => {
    const [out] = orderAgainCartLines([line({ qty: 2 })]);
    expect(out.qty).toBe(2);
    expect(out.boxes).toBeUndefined();
  });

  it("a cancelled order's cancelled line of 1 comes back as one box", () => {
    const out = orderAgainCartLines([sold(1, { status: "CANCELLED" })], "CANCELLED");
    expect(out[0]).toMatchObject({ qty: 10, boxes: 1, pieces: 0 });
  });
});

// W-2424: a variant line re-orders under "<Family> - <Variant>", a plain product under its own name.
describe("orderAgainCartLines names (W-2424)", () => {
  it("composes the family name for a variant and leaves a plain product alone", () => {
    const out = orderAgainCartLines([
      line({
        productId: "v1",
        product: {
          name: "Mango",
          variantName: "Mango",
          parentProductId: "f1",
          parent: { name: "Acme Pods" },
          unit: "each",
        },
      }),
      line({ productId: "p2" }),
    ]);
    expect(out.map((l) => l.name)).toEqual(["Acme Pods - Mango", "Widget"]);
  });
});
