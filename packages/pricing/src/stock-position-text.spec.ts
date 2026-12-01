import { stockPositionLines } from "./stock-position-text";

const base = {
  availablePieces: 24,
  reservedPieces: 6,
  onHandPieces: 30,
  incomingPieces: 12,
  incomingPoCount: 1,
  draftPieces: 12,
};

describe("stockPositionLines (W-1478)", () => {
  it("reads every figure with the live pack's box split", () => {
    expect(stockPositionLines(base, 12).map((p) => p.text)).toEqual([
      "On hand 30 pcs (2 boxes + 6 pcs)",
      "Reserved 6 pcs",
      "Available 24 pcs (2 boxes)",
      "Incoming 12 pcs (1 box) on 1 PO",
      "In drafts 12 pcs (1 box)",
    ]);
  });

  it("names the purchase orders in the plural and drops zero incoming and drafts", () => {
    const two = stockPositionLines(
      { ...base, incomingPieces: 5, incomingPoCount: 2, draftPieces: 0 },
      0,
    );
    expect(two.map((p) => p.text)).toEqual([
      "On hand 30 pcs",
      "Reserved 6 pcs",
      "Available 24 pcs",
      "Incoming 5 pcs on 2 POs",
    ]);
    const none = stockPositionLines(
      { ...base, incomingPieces: 0, incomingPoCount: 0, draftPieces: 0 },
      0,
    );
    expect(none.map((p) => p.key)).toEqual(["onHand", "reserved", "available"]);
  });

  it("warns only on an available figure at or below zero", () => {
    const short = stockPositionLines({ ...base, availablePieces: -4, onHandPieces: 2 }, 0);
    expect(short.find((p) => p.key === "available")).toEqual({
      key: "available",
      text: "Available -4 pcs",
      warn: true,
    });
    expect(short.filter((p) => p.warn).map((p) => p.key)).toEqual(["available"]);
    expect(
      stockPositionLines({ ...base, availablePieces: 0 }, 0).find((p) => p.key === "available")
        ?.warn,
    ).toBe(true);
  });

  it("says a recipe product's stock follows its components, and still shows what is coming", () => {
    const recipe = stockPositionLines(
      { ...base, availablePieces: null, reservedPieces: null, onHandPieces: null, draftPieces: 0 },
      12,
    );
    expect(recipe.map((p) => p.text)).toEqual([
      "Stock follows its components",
      "Incoming 12 pcs (1 box) on 1 PO",
    ]);
  });

  it("says at least for on hand and reserved when the open-order window was full", () => {
    expect(
      stockPositionLines(base, 0, { reservedComplete: false })
        .map((p) => p.text)
        .slice(0, 3),
    ).toEqual(["On hand at least 30 pcs", "Reserved at least 6 pcs", "Available 24 pcs"]);
  });
});
