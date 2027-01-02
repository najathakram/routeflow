import { flavorLabel } from "./product-variant-name";

const whole = (name: string, variantName: string | null) => ({
  name,
  variantName,
  nameIsWhole: true,
});
const BLUE = whole("Acme Bar Ultra 50K -Blue Razz Ice - 5ct", "Blue Razz Ice");

describe("the flavor alone, under its family (W-4049)", () => {
  it.each([
    ["the family says the pack", BLUE, "Acme Bar Ultra 50K 5ct", "Blue Razz Ice"],
    ["the same pack written another way", BLUE, "Acme Bar Ultra 50K (5-CT)", "Blue Razz Ice"],
    ["the family doesn't say the pack", BLUE, "Acme Bar Ultra 50K", "Blue Razz Ice 5ct"],
    ["the flavor says the pack", whole("Acme Bar Mint 5 ct", "Mint 5ct"), "Acme Bar", "Mint 5ct"],
    [
      "another pack than the family",
      whole("Acme Bar Mint 10ct", "Mint"),
      "Acme Bar 5ct",
      "Mint 10ct",
    ],
    ["a pack behind a slash", whole("Acme Bar Mint 15/Box", "Mint"), "Acme Bar", "Mint 15/Box"],
    ["an old short product", { name: "Mint" }, "Acme Bar 5ct", "Mint"],
    ["the family's name in front", whole("Acme Bar Mint", "Acme Bar Mint"), "Acme Bar", "Mint"],
    ["a dash behind the family's name", { name: "Acme Bar - Mint" }, "Acme Bar", "Mint"],
    [
      "another number, not cut",
      { name: "Acme Bar 15.5 Mint" },
      "Acme Bar 15",
      "Acme Bar 15.5 Mint",
    ],
    ["no flavor on a whole name", whole("Acme Bar Mint", ""), "Acme Bar", null],
    ["the flavor is the family", whole("Acme Bar", "Acme Bar"), "Acme Bar", null],
    ["no family", BLUE, undefined, null],
    ["a blank family", BLUE, " ", null],
  ])("%s", (_why, product, family, label) => {
    expect(flavorLabel(product, family)).toBe(label);
  });

  it("two sizes of one flavor never look the same", () => {
    const sizes = ["5ct", "10ct", "10 Pack"].map((s) => whole(`Acme Bar Mint ${s}`, "Mint"));
    expect(sizes.map((p) => flavorLabel(p, "Acme Bar"))).toEqual([
      "Mint 5ct",
      "Mint 10ct",
      "Mint 10 Pack",
    ]);
  });

  it.each([
    ["10/5ct", "20/5ct"],
    ["10x5ct", "20x5ct"],
    ["12oz", "20oz"],
    ["12 fl oz", "20 fl oz"],
    ["30ml", "100ml"],
    ["20mg", "50mg"],
  ])("%s and %s stay apart, and a family that says the size drops it", (a, b) => {
    const label = (size: string, family: string) =>
      flavorLabel(whole(`Acme Bar Mint ${size}`, "Mint"), family);
    expect([label(a, "Acme Bar"), label(b, "Acme Bar")]).toEqual([`Mint ${a}`, `Mint ${b}`]);
    expect([label(a, `Acme Bar ${a}`), label(b, `Acme Bar ${a}`)]).toEqual(["Mint", `Mint ${b}`]);
  });
});
