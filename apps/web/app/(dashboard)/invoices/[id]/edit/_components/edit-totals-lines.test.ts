import { summarizeByFamily } from "@routeflow/pricing";
import { editTotalsLines } from "./edit-totals-lines";

// W-2719: the Edit invoice form as counted lines.
const fam = { key: "fam", name: "Acme Pod" };
const count = (lines: ReturnType<typeof editTotalsLines>) =>
  summarizeByFamily(lines, () => fam).map((r) => [r.headline, r.detail]);
const form = (over: object) => ({
  productId: "p1",
  description: "",
  unitPrice: 2,
  qty: 1,
  ...over,
});

describe("editTotalsLines", () => {
  it("a locked line keeps its stored split and qty; its loose pieces add to another line's", () => {
    const lines = editTotalsLines(
      [
        form({ id: "a", qty: 25, unitsPerBox: 10, locked: true, storedBoxes: 2, storedPieces: 5 }),
        form({ productId: "p2", qty: 5 }),
      ],
      [],
    );
    expect(lines[0]).toMatchObject({ qty: 25, boxes: 2, pieces: 5, unitsPerBox: 10 });
    expect(count(lines)).toEqual([["2 boxes · 10 pcs", null]]); // 5 loose here, 5 more on p2
  });

  it("a new charge is not goods, as on New invoice", () => {
    const fee = form({ productId: null, description: "Delivery fee", charge: true });
    expect(editTotalsLines([fee], [])).toEqual([]);
  });

  it("the blank first row is not counted", () => {
    const blank = form({ productId: null, unitPrice: 0 });
    expect(editTotalsLines([blank, form({ qty: 3 })], [])).toHaveLength(1);
  });

  it("a sent sale's unit line counts its pieces", () => {
    const [line] = editTotalsLines(
      [form({ id: "a", qty: 2, unitLabel: "Case" })],
      [{ id: "a", productId: "p1", unitLabel: "Case", unitsPerBox: 12 }],
    );
    expect(line).toMatchObject({ unitLabel: "Case", boxes: 2, qty: 24, unitsPerBox: 12 });
  });
});
