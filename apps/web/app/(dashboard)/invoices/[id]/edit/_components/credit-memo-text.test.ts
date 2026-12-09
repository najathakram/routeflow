import { reductionMemoText } from "./credit-memo-text";

const line = (over: Record<string, unknown>) => ({
  sourceLineId: "l",
  productId: "p",
  description: "Acme widget",
  qty: 2,
  boxes: null,
  pieces: null,
  unitsPerBox: null,
  ...over,
});

describe("reductionMemoText (W-1722)", () => {
  it("is a plain statement of what the memo credits: names the invoice and each line, never 'edited' or 'Removed'", () => {
    const t = reductionMemoText("INV-104", [
      line({ description: "Acme widget", qty: 24, boxes: 2, pieces: 0, unitsPerBox: 12 }),
      line({ description: "Acme bolt", qty: 3 }),
    ] as never);
    expect(t).toBe("Credit toward invoice INV-104: Acme widget 2 boxes, Acme bolt 3 pcs.");
    expect(t).not.toMatch(/edited|removed/i);
  });

  it("a boxed line stored without a split has its qty in boxes: 2 of a 12-pack reads '2 boxes'", () => {
    const t = reductionMemoText("INV-1", [
      line({ description: "Acme 12-pack", qty: 2, unitsPerBox: 12 }),
    ] as never);
    expect(t).toContain("Acme 12-pack 2 boxes");
    expect(t).not.toMatch(/pcs|pieces/);
  });

  it("a part box on a pack line stored without a split keeps its figure: 1.5 reads '1.5 boxes', 0.5 never reads '0'", () => {
    const one = reductionMemoText("INV-1", [
      line({ description: "Acme 12-pack", qty: 1.5, unitsPerBox: 12 }),
    ] as never);
    const half = reductionMemoText("INV-1", [
      line({ description: "Acme 12-pack", qty: 0.5, unitsPerBox: 12 }),
    ] as never);
    expect(one).toContain("Acme 12-pack 1.5 boxes");
    expect(half).toContain("Acme 12-pack 0.5 boxes");
    expect(half).not.toMatch(/ 0 /);
  });

  it("a line with no pack (unitsPerBox null or 1) still reads in pieces", () => {
    const t = reductionMemoText("INV-1", [
      line({ description: "Acme bolt", qty: 3 }),
      line({ description: "Acme nut", qty: 4, unitsPerBox: 1 }),
    ] as never);
    expect(t).toContain("Acme bolt 3 pcs");
    expect(t).toContain("Acme nut 4 pcs");
    expect(t).not.toMatch(/box/);
  });

  it("no lines still says what it is", () => {
    expect(reductionMemoText("INV-1", undefined)).toBe("Credit toward invoice INV-1.");
  });

  it("stays within the reason's 500 characters, telling how many lines are left out", () => {
    const many = Array.from({ length: 60 }, (_, i) =>
      line({ description: `Acme item ${i}`, qty: 1 }),
    );
    const t = reductionMemoText("INV-1", many as never);
    expect(t.length).toBeLessThanOrEqual(500);
    expect(t).toMatch(/and \d+ more\.$/);
  });
});
