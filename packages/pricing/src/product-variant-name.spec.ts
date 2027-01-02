import { flavorLabel } from "./product-variant-name";

const whole = (name: string, variantName: string | null) => ({
  name,
  variantName,
  nameIsWhole: true,
});
const BLUE = whole("Acme Bar Ultra 50K -Blue Razz Ice - 5ct", "Blue Razz Ice");

describe("a flavor under its family: the printed name without what the family says (W-4049)", () => {
  it.each([
    ["the family says the pack", BLUE, "Acme Bar Ultra 50K 5ct", "Blue Razz Ice"],
    ["the same pack written another way", BLUE, "Acme Bar Ultra 50K (5-CT)", "Blue Razz Ice"],
    ["the family doesn't say the pack", BLUE, "Acme Bar Ultra 50K", "Blue Razz Ice - 5ct"],
    ["the flavor says the pack", whole("Acme Bar Mint 5 ct", "Mint 5ct"), "Acme Bar", "Mint 5 ct"],
    ["another pack", whole("Acme Bar Mint 10ct", "Mint"), "Acme Bar 5ct", "Mint 10ct"],
    [
      "the same unit word",
      whole("Acme Bar Mint 10 Pack", "Mint"),
      "Acme 5 Pack",
      "Bar Mint 10 Pack",
    ],
    [
      "a bigger number",
      whole("Acme Bar Mint 1 1/2 oz", "Mint"),
      "Acme Bar 1/2 oz",
      "Mint 1 1/2 oz",
    ],
    ["a smaller number", whole("Acme Bar Mint .5g", "Mint"), "Acme Bar 5g", "Mint .5g"],
    ["a pack in brackets", whole("Acme Bar Mint (5ct)", "Mint"), "Acme Bar 5ct", "Mint"],
    ["an extra word", whole("Acme Bar Puffs Mint - 5ct", "Mint"), "Acme Bar 5ct", "Puffs Mint"],
    ["the flavor changed", whole("Acme Bar - Mint - 5ct", "Ice"), "Acme Bar", "Mint - 5ct"],
    ["the same, pack said", whole("Acme Bar - Mint - 5ct", "Ice"), "Acme Bar 5ct", "Mint"],
    ["a flavor within a word", whole("Acme Bar Blueberry", "Berry"), "Acme Bar", "Blueberry"],
    [
      "a flavor with a word of the family",
      whole("Acme Ice Bar - Ice Mint Bar - 5ct", "Ice Mint Bar"),
      "Acme Ice Bar 5ct",
      "Ice Mint Bar",
    ],
    ["a code the family says", whole("Acme X2 50K-MINT", "MINT"), "Acme X2", "50K-MINT"],
    ["a letter's mark", whole("Acme Bar Mint+ 5ct", "Mint"), "Acme Bar 5ct", "Mint+"],
    ["a number before the flavor", whole("Acme Bar 15 Mint", "Mint"), "Acme Bar 15", "Mint"],
    [
      "a family's word ends the flavor",
      whole("Acme Ice Bar - Grape Ice - 5ct", "Mint"),
      "Acme Ice Bar 5ct",
      "Grape Ice",
    ],
    [
      "the same, saved with a dash",
      whole("Acme Ice Bar - Grape Ice - 5ct", "Grape-Ice"),
      "Acme Ice Bar 5ct",
      "Grape Ice",
    ],
    [
      "a family's word starts the flavor",
      whole("Acme Ice Bar - Ice Mint - 5ct", "Cool Mint"),
      "Acme Ice Bar 5ct",
      "Ice Mint",
    ],
    [
      "a word behind the saved flavor",
      whole("Acme Red Cigar Apple Red 5 Pack", "Apple"),
      "Acme Red Cigar 5 Pack",
      "Apple Red",
    ],
    [
      "a word of the family's middle",
      whole("Acme Bar Mint 5ct", "Mint"),
      "Acme Bar 5ct & 10ct",
      "Mint 5ct",
    ],
    ["the family's last word", whole("Acme Bar Mint 10ct", "Mint"), "Acme Bar 5ct & 10ct", "Mint"],
    ["a family's word said twice", whole("Acme 5ct Mint 5ct", "Mint"), "Acme 5ct", "Mint 5ct"],
    [
      "two numbers, not one",
      whole("Acme Bar Mint 2 (5ct)", "Mint"),
      "Acme Bar 25ct",
      "Mint 2 (5ct)",
    ],
    [
      "two numbers in brackets",
      whole("Acme Bar Mint 1 (2oz)", "Mint"),
      "Acme Bar 12oz",
      "Mint 1 (2oz)",
    ],
    [
      "two numbers in the family",
      whole("Acme Bar 5000 - Mint - 10ct", "Mint"),
      "Acme Bar 5000 10ct",
      "Mint",
    ],
    ["a number flavor inside a size", whole("Acme Dye 1 12oz", "1"), "Acme Dye 2oz", "1 12oz"],
    [
      "a number flavor before a number and a fraction",
      whole("Acme Dye 1 1 ½ oz 10ct", "1"),
      "Acme Dye ½ oz 10ct",
      "1 1 ½ oz",
    ],
    ["an old short product", { name: "Mint" }, "Acme Bar 5ct", "Mint"],
    [
      "an old short product with another flavor",
      { name: "Mint 5ct", variantName: "Mint 10ct" },
      "Acme Bar",
      "Mint 10ct",
    ],
    ["the family's name in front", whole("Acme Bar Mint", "Acme Bar Mint"), "Acme Bar", "Mint"],
    ["a dash behind the family's name", { name: "Acme Bar - Mint" }, "Acme Bar", "Mint"],
    ["another number", { name: "Acme Bar 15.5 Mint" }, "Acme Bar 15", "Acme Bar 15.5 Mint"],
    ["no flavor on a whole name", whole("Acme Bar Mint", ""), "Acme Bar", null],
    ["the flavor is the family", whole("Acme Bar", "Acme Bar"), "Acme Bar", null],
    ["nothing is left", whole("Acme Bar 5ct", "Mint"), "Acme Bar 5ct", null],
    ["no family", BLUE, undefined, null],
    ["a blank family", BLUE, " ", null],
  ])("%s", (_why, product, family, label) => {
    expect(flavorLabel(product, family)).toBe(label);
  });

  it.each([
    ["5ct", "10ct"],
    ["10/5ct", "20/5ct"],
    ["10x5ct", "20x5ct"],
    ["24×12oz", "12×12oz"],
    ["24 x 12 oz", "12 x 12 oz"],
    ["24-12oz", "12-12oz"],
    ["10*5ct", "20*5ct"],
    ["12 fl oz", "20 fl oz"],
    ["30ml", "100ml"],
    ["1L", "2L"],
    ["1/2 gal", "1 gal"],
    ["100s", "200s"],
    ["Box of 5", "Box of 10"],
    ["3.5g", "7g"],
    ["1lb", "2lb"],
    ["5%", "2%"],
    ["1 1/2 oz", "2 1/2 oz"],
    ["1 ½ oz", "½ oz"],
    ["½ oz", "1 ½ oz"],
    ["5 %", "2 %"],
    ["Small", "Large"],
  ])("%s and %s stay apart, and a family that says the size drops it", (a, b) => {
    const label = (size: string, family: string) =>
      flavorLabel(whole(`Acme Bar Mint ${size}`, "Mint"), family);
    expect([label(a, "Acme Bar"), label(b, "Acme Bar")]).toEqual([`Mint ${a}`, `Mint ${b}`]);
    expect([label(a, `Acme Bar ${a}`), label(b, `Acme Bar ${a}`)]).toEqual(["Mint", `Mint ${b}`]);
  });
});
