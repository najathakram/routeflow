import { linePrefillFor } from "./bill-case-prefill";

const cola = { id: "p5", name: "Acme Cola", averageCost: "8.25", unitsPerBox: 5 };
const blank = { unitCost: "", packSize: "" };

describe("linePrefillFor (W-2135 PR-A)", () => {
  it("prefills the case size and case cost on an empty cost", () => {
    expect(linePrefillFor(cola, blank)).toMatchObject({ packSize: "5", unitCost: "41.2500" });
  });
  it("keeps a typed cost on a product re-pick, still sets the case size", () => {
    const patch = linePrefillFor(
      { ...cola, averageCost: "41.25" },
      { unitCost: "41.25", packSize: "5" },
    );
    expect(patch.unitCost).toBeUndefined();
    expect(patch.packSize).toBe("5");
  });
  it("a product with no case size leaves a boxed row's cost and pack alone", () => {
    const patch = linePrefillFor(
      { id: "p1", name: "Acme Bag", averageCost: "2.5" },
      { unitCost: "", packSize: "6" },
    );
    expect(patch).toEqual({ productId: "p1", description: "Acme Bag" });
  });
  it("a piece row of a no-case product gets the piece cost", () => {
    expect(linePrefillFor({ id: "p1", name: "Acme Bag", averageCost: "2.5" }, blank).unitCost).toBe(
      "2.5000",
    );
  });
});
