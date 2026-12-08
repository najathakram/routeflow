import { unitsLabel, unitsLabelParts } from "./units-label";

describe("unitsLabel", () => {
  it("shows the piece count with a box split for a boxed product", () => {
    expect(unitsLabel(1240, 24)).toBe("1,240 pcs (51 boxes + 16 pcs)");
  });
  it("keeps the product's own unit noun when not boxed", () => {
    expect(unitsLabel(45.5, null, "kg")).toBe("45.5 kg");
    expect(unitsLabel(45.5, 1, "kg")).toBe("45.5 kg");
  });
  it("falls back to pcs when no unit is known", () => {
    expect(unitsLabel(7)).toBe("7 pcs");
  });
  it("says the count once when there is no whole box (B1478)", () => {
    expect(unitsLabel(21, 24)).toBe("21 pcs");
    expect(unitsLabel(24, 24)).toBe("24 pcs (1 box)");
  });
  it("never uses the box noun for a boxed piece count", () => {
    expect(unitsLabel(0, 24, "case")).toBe("0 pcs");
  });
  it("accepts Decimal strings and degrades to a dash", () => {
    expect(unitsLabel("12", null, "kg")).toBe("12 kg");
    expect(unitsLabel(undefined)).toBe("—");
    expect(unitsLabel("abc")).toBe("—");
  });
});

describe("unitsLabelParts (OB-7)", () => {
  it("splits the piece count from the box breakdown", () => {
    expect(unitsLabelParts(1240, 24)).toEqual(["1,240 pcs", "(51 boxes + 16 pcs)"]);
    expect(unitsLabelParts(24, 24)).toEqual(["24 pcs", "(1 box)"]);
  });
  it("gives a single part when there is no box unit or no whole box", () => {
    expect(unitsLabelParts(45.5, null, "kg")).toEqual(["45.5 kg"]);
    expect(unitsLabelParts(45.5, 1, "kg")).toEqual(["45.5 kg"]);
    expect(unitsLabelParts(7)).toEqual(["7 pcs"]);
    expect(unitsLabelParts(21, 24)).toEqual(["21 pcs"]);
    expect(unitsLabelParts(0, 24, "case")).toEqual(["0 pcs"]);
    expect(unitsLabelParts(undefined)).toEqual(["—"]);
  });

  // Parity: unitsLabel output over every fixture (all pre-existing cases plus edges)
  // stays byte-identical to the strings it produced before the split.
  const fixtures: Array<[Parameters<typeof unitsLabel>, string]> = [
    [[1240, 24], "1,240 pcs (51 boxes + 16 pcs)"],
    [[45.5, null, "kg"], "45.5 kg"],
    [[45.5, 1, "kg"], "45.5 kg"],
    [[7], "7 pcs"],
    [[21, 24], "21 pcs"],
    [[24, 24], "24 pcs (1 box)"],
    [[0, 24, "case"], "0 pcs"],
    [["12", null, "kg"], "12 kg"],
    [[undefined], "—"],
    [["abc"], "—"],
    [[48, 24, "case"], "48 pcs (2 boxes)"],
    [[50, "24" as unknown as number, "case"], "50 pcs (2 boxes + 2 pcs)"],
    [[5, 0, " gallon "], "5 gallon"],
    [[1000000, 12], "1,000,000 pcs (83333 boxes + 4 pcs)"],
  ];
  it.each(fixtures)(
    "unitsLabel(%j) is byte-identical and equals the joined parts",
    (args, expected) => {
      expect(unitsLabel(...args)).toBe(expected);
      expect(unitsLabelParts(...args).join(" ")).toBe(expected);
    },
  );
});
