import fc from "fast-check";
import { summarizeLineCounts, type CountableLine } from "./line-counts";
import { summarizeByProduct } from "./product-name-groups";
import { productFamily, type FamilyProduct } from "./product-totals";

type L = CountableLine & { p: FamilyProduct | null | undefined };
const product = (name: string, parent?: { id: string; name: string }): FamilyProduct => ({
  id: name,
  name,
  parentProductId: parent?.id ?? null,
  parent: parent && { name: parent.name },
});
/** Loose pieces: line 1 has 1, line 2 has 2, and so on. */
const lines = (...products: Array<string | L["p"]>): L[] =>
  products.map((p, i) => ({
    qty: i + 1,
    unit: "each",
    product: { unit: "each", unitsPerBox: null },
    p: typeof p === "string" ? product(p) : p,
  }));
const rows = (...products: Array<string | L["p"]>) =>
  summarizeByProduct(lines(...products), (l) => l.p).map((r) => [
    r.name.replace(/\u00a0/g, " "),
    r.headline,
  ]);

describe("summarizeByProduct (W-2719): flavors that are separate products", () => {
  it("adds up what the name says before the dash, whatever its case, spaces and dash", () => {
    expect(
      rows("Acme Pod 30K 5-CT - Mint", "ACME POD 30k 5ct - Grape", "Acme  Pod 30K 5 CTS – Lime"),
    ).toEqual([["Acme Pod 30K 5-CT", "6 pcs"]]);
  });

  it("keeps a product with one flavor on the invoice under its full name", () => {
    const names = [
      "ACME POD 30K 5-CT - MINT",
      "ACME POD 30K 5-CT - MANGO",
      "ACME BAR 15K 5CT - ICE",
    ];
    const sold = lines(...names).map((l, i) => ({ ...l, qty: [10, 15, 3][i] }));
    expect(summarizeByProduct(sold, (l) => l.p).map((r) => [r.name, r.headline])).toEqual([
      ["ACME POD 30K 5-CT", "25 pcs"],
      ["ACME BAR 15K 5CT - ICE", "3 pcs"],
    ]);
  });

  it("keeps models named before the dash apart, and groups one whose number is not a size", () => {
    const models = ["ACME BAR WAVE 15K 5CT", "ACME BAR WAVE X 25K 5CT", "ACME BAR WAVE 2 5CT"];
    const sold = ["MINT", "ICE"].flatMap((flavor) => models.map((m) => `${m} - ${flavor}`));
    expect(rows(...sold)).toEqual([
      ["ACME BAR WAVE 15K 5CT", "5 pcs"],
      ["ACME BAR WAVE X 25K 5CT", "7 pcs"],
      ["ACME BAR WAVE 2 5CT", "9 pcs"],
    ]);
  });

  it("puts a size or a model the flavor holds in the row's name, so no two rows read the same", () => {
    const juice = ["Mint 3mg", "Ice 3mg", "Mint 6mg", "Ice 6mg"].map(
      (f) => `Acme Juice 60ML - ${f}`,
    );
    expect(rows(...juice)).toEqual([
      ["Acme Juice 60ML - 3MG", "3 pcs"],
      ["Acme Juice 60ML - 6MG", "7 pcs"],
    ]);
    const bars = ["Mint", "Ice", "X Mint", "X Ice"];
    expect(rows(...bars.map((f) => `Acme Bar 25K 5CT - ${f}`))).toEqual([
      ["Acme Bar 25K 5CT", "3 pcs"],
      ["Acme Bar 25K 5CT - X", "7 pcs"],
    ]);
  });

  it("reads .5 as 0.5, leaves a UPC out, and cuts at the last dash", () => {
    expect(rows("Acme Gummy .5MG 10CT - Mint", "Acme Gummy 0.5MG 10CT - Ice")).toEqual([
      ["Acme Gummy .5MG 10CT", "3 pcs"],
    ]);
    const upc = ["Acme Bar 15K - Mint UPC:- 012345678905", "Acme Bar 15K - Lime 123456789012"];
    expect(rows(...upc)).toEqual([["Acme Bar 15K", "3 pcs"]]);
    expect(rows("Acme - Pod 30K - Mint", "Acme - Pod 30K - Lime")).toEqual([
      ["Acme - Pod 30K", "3 pcs"],
    ]);
  });

  it("says how many lines a row counts when another line of the same start holds a word not known", () => {
    const flavors = ["S'mores", "S’mores Dark", "L'Orange", "Mint"];
    expect(rows(...flavors.map((f) => `Acme Pod 30K - ${f}`))).toEqual([
      ["Acme Pod 30K (2 of 4 lines)", "5 pcs"],
      ["Acme Pod 30K - S’mores Dark", "2 pcs"],
      ["Acme Pod 30K - L'Orange", "3 pcs"],
    ]);
    const sizes = ["Mint Large", "Lime Large", "Kiwi Larges", "Kiwi Small"];
    expect(rows(...sizes.map((f) => `Acme Pod 30K - ${f}`)).map(([name]) => name)).toEqual([
      "Acme Pod 30K - LARGE (2 of 3 lines)",
      "Acme Pod 30K - Kiwi Larges",
      "Acme Pod 30K - Kiwi Small",
    ]);
  });

  it("a minus typed either way is the same minus", () => {
    const lens = ["Mint -2.00", "Lime (–2.00)", "Kiwi −2.00"].map(
      (f) => `Acme Lens Pair 1.6 - ${f}`,
    );
    expect(rows(...lens)).toEqual([["Acme Lens Pair 1.6 - -2.00", "6 pcs"]]);
  });

  it("a dash typed before a count is no minus", () => {
    expect(rows("Acme Pod 30K -5CT - Mint", "Acme Pod 30K 5-CT - Lime")).toEqual([
      ["Acme Pod 30K -5CT", "3 pcs"],
    ]);
  });

  it("counts the product without a flavor in the group of its name", () => {
    const pod = "Acme Pod 30K 5CT";
    const one = [["Acme Pod 30K 5CT", "6 pcs"]];
    expect(rows(pod, `${pod} - Mint`, `${pod} - Ice`)).toEqual(one);
    expect(rows(`${pod} - Mint`, `${pod} - Ice`, "ACME POD 30K 5-CT")).toEqual(one);
  });

  it.each([
    ["quarts and gallons", ["Acme Motor Oil 5W30 - 1 qt", "Acme Motor Oil 5W30 - 1 gal"]],
    ["inches and feet in letters", ["Acme Steel Chain G70 - 6 in", "Acme Steel Chain G70 - 6 ft"]],
    ["5x7 feet and inches", ["Acme Floor Mat 90 - Kiwi 5x7 ft", "Acme Floor Mat 90 - Lime 5x7 in"]],
    [
      "5x7 feet and inches in full",
      ["Acme Floor Mat 90 - Kiwi 5x7 feet", "Acme Floor Mat 90 - Lime 5x7 inches"],
    ],
    ["2.00 and -2.00", ["Acme Reading Lens 1.6 - Lime 2.00", "Acme Reading Lens 1.6 - Kiwi -2.00"]],
    [
      "2.00 and a minus in brackets",
      ["Acme Reading Lens 1.6 - Kiwi 2.00", "Acme Reading Lens 1.6 - Lime (-2.00)"],
    ],
    [
      "2.00 and a minus typed as a long dash",
      ["Acme Reading Lens 1.6 - Kiwi 2.00", "Acme Reading Lens 1.6 - Lime –2.00"],
    ],
    [
      "a second figure with and without its minus",
      ["Acme Lens Pair 1.6 - Kiwi -2.00/1.25", "Acme Lens Pair 1.6 - Lime -2.00/-1.25"],
    ],
    [
      "sizes joined to a color",
      ["L", "M", "S"].map((size) => `Acme Glove 8MIL - Size ${size}-Mint`),
    ],
    [
      "sizes joined to a length",
      ["Acme Glove 8MIL - Lime L-Long", "Acme Glove 8MIL - Lime m-Long"],
    ],
    [
      "sizes after the dash",
      "Small Medium Large XS S M L XL XXL XXXL 2XL 3XL SM MED LG"
        .split(" ")
        .map((size) => `Acme Glove 8MIL - Mint ${size}`),
    ],
    [
      "sizes before the dash",
      "Small Medium Large XS S M L XL XXL 2XL 3XL"
        .split(" ")
        .map((size) => `Acme Glove 8MIL ${size} - Mint`),
    ],
    ...[
      ["Large", "Extra Large"],
      ["Large", "XX-Large"],
      ["Small", "Extra Small"],
      ["XLarge", "XXLarge"],
      ["LRG", "SML"],
    ].flatMap(([a, b]): Array<[string, string[]]> => [
      [
        `${a} and ${b} after the dash`,
        [`Acme Glove 8MIL - Mint ${a}`, `Acme Glove 8MIL - Lime ${b}`],
      ],
      [
        `${a} and ${b} before the dash`,
        [`Acme Glove 8MIL ${a} - Mint`, `Acme Glove 8MIL ${b} - Lime`],
      ],
    ]),
    ...[
      ["X Mango Large", "Mint X-Large"],
      ["X Large Mint", "Lime X-Large"],
      ["X Mango L", "Mint X-L"],
      ["2X Mango Large", "Mint 2X-Large"],
      ["Extra Mango Small", "Mint Extra Small"],
      ["Extra Süß", "Süß"],
      ["Extra Léger", "Léger"],
      ["X-Lémon", "Mango"],
      ["Extra S'mores", "XS Mango"],
      ["Extra S´mores", "XS Mango"],
      ["Extra S‘mores", "XS Mango"],
      ["S'mores", "S Mango"],
      ["S’mores", "S Mango"],
      ["S‘mores", "S Mango"],
      ["L'Orange", "L"],
      ["Extra S\u0301liwka", "XS Mango"], // the accent typed as a character of its own
      ["Kiwi UPC -2.00", "Lime UPC 2.00"],
      ["UPC É Mango", "Mango"],
      ["-5ctsé", "5ctsé"],
      ["5ctsé", "5cté"],
    ].map((pair): [string, string[]] => [
      pair.join(" and "),
      pair.map((flavor) => `Acme Glove 8MIL - ${flavor}`),
    ]),
    ["SPH-2.00 and SPH 2.00", ["Acme Lens Pair 1.6 - SPH-2.00", "Acme Lens Pair 1.6 - SPH 2.00"]],
    ["SPH–2.00 and SPH 2.00", ["Acme Lens Pair 1.6 - SPH–2.00", "Acme Lens Pair 1.6 - SPH 2.00"]],
    ["-20 C and -20 F", ["Acme Ice Pack 2X - Lime -20 C", "Acme Ice Pack 2X - Kiwi -20 F"]],
    ["X-Mango and Mango", ["Acme Fruit Pod 30K - X-Mango", "Acme Fruit Pod 30K - Mango"]],
    ["Pro X-Mango and Pro Mango", ["Acme Bar 30K - Pro X-Mango", "Acme Bar 30K - Pro Mango"]],
    ["5 CT X-Mango and 5 CT Mango", ["Acme Bar 30K - 5 CT X-Mango", "Acme Bar 30K - 5 CT Mango"]],
    ["Indonesia", ["Acme Fruit Pod 30K - Indonesia Mango", "Acme Fruit Pod 30K - Mango"]],
    ["Indonasia", ["Acme Fruit Pod 30K - Indonasia Mango", "Acme Fruit Pod 30K - Mango"]],
    [
      "goods that share only a count typed -12CT",
      ["Acme Shop -12CT - Tray", "Acme Shop -12CT - Cup"],
    ],
    ["mm and cm", ["Acme Hex Bolt M8 - 20 mm", "Acme Hex Bolt M8 - 20 cm"]],
    ["kg and liter", ["Acme Dog Food 2X - 5 kg", "Acme Dog Food 2X - 5 liter"]],
    ["inches typed as two marks", ["Acme Steel Chain 6'' - Mint", "Acme Steel Chain 6' - Mint"]],
    ["marks after a space", ['Acme Steel Chain 6 " - Mint', "Acme Steel Chain 6 ' - Mint"]],
    ["X + and X", ["Acme Bar X + 25K - Mint", "Acme Bar X 25K - Mint"]],
    ["a + after the dash", ["Acme Bar 25K - Mint +", "Acme Bar 25K - Mint"]],
    ["+2.00 and -2.00", ["Acme Reading Glasses +2.00 - Mint", "Acme Reading Glasses -2.00 - Mint"]],
    ["70% and 70", ["Acme Rubbing Alcohol 70% - Mint", "Acme Rubbing Alcohol 70 - Mint"]],
    ["a brand with a mark", ["Acme # 12oz - Hot Cups", "Acme # 12oz - Lids"]],
    [
      "a strength the start has too",
      ["Acme Juice Duo 3MG 6MG - Mint 3MG", "Acme Juice Duo 3MG 6MG - Mint 6MG"],
    ],
    ["a model the start has too", ["Acme X Bar 25K - Mint", "Acme X Bar 25K - X Mint"]],
    [
      "counts behind the word UPC",
      ["Acme Bar Max 15K UPC 10 CT - Mint", "Acme Bar Max 15K UPC 20 CT - Mint"],
    ],
    [
      "15K, 25K, X, X2",
      [
        "Acme Bar 15K 5CT - Mint",
        "Acme Bar 25K 5CT - Mint",
        "Acme Bar X2 5CT - Mint",
        "Acme Bar X 5CT - Mint",
      ],
    ],
    ["5-CT and 10-CT", ["Acme Bar 15K 5-CT - Mint", "Acme Bar 15K 10-CT - Lime"]],
    ["a strength after the dash", ["Acme Bar 15K 5CT - 3MG", "Acme Bar 15K 5CT - 6MG"]],
    ["X and X+", ["Acme X 25K - Mint", "Acme X+ 25K - Mint"]],
    [".5 and 5", ["Acme Gummy .5MG 10CT - Mint", "Acme Gummy 5MG 10CT - Mint"]],
    [
      "feet and inches before the dash",
      [
        'Acme Steel Chain 6" - Mint',
        "Acme Steel Chain 6' - Mint",
        "Acme Steel Chain 6\u201d - Mint",
        "Acme Steel Chain 6\u2019 - Mint",
      ],
    ],
    ["feet and inches after the dash", ['Acme Chain 5K - 6"', "Acme Chain 5K - 6'"]],
    [
      "fractions before the dash",
      [
        "Acme Hinge 3 \u00bd in - Lime",
        "Acme Door Hinge 3 \u00bd in - Lime",
        "Acme Door Hinge 3 \u00bc in - Lime",
      ],
    ],
    ["fractions after the dash", ["Acme Hinge 5K - \u00bdin", "Acme Hinge 5K - \u00bcin"]],
    ["sizes behind the word UPC", ["Acme Bar 60ML UPC 3MG - Mint", "Acme Bar 60ML UPC 6MG - Ice"]],
    ["part numbers of 8 digits", ["Acme Saw 18V 10012345 - Mint", "Acme Saw 18V 10012346 - Mint"]],
    [
      "a model after the dash",
      ["Acme Bar 25K 5CT - Model Mint", "Acme Bar 25K 5CT - Model X Mint"],
    ],
    [
      "version words",
      ["Mint", "Pro Mint", "Max Mint", "Mint (CHINA)", "Mint (INDO)"].map(
        (f) => `Acme Bar 25K 5CT - ${f}`,
      ),
    ],
    [
      "a version as the last part",
      ["Acme Bar 15K 5CT Mint - CHINA", "Acme Bar 15K 5CT Mint - INDO"],
    ],
    ["a whole brand", ["Acme - Rose 100ML", "Acme - Oud 100ML"]],
    ["a brand with a number", ["3M - Duct Tape", "3M - Safety Glasses", "A1 - Tape", "A1 - Bulbs"]],
    [
      "a brand with only a size",
      ["Acme 12oz - Hot Cups", "Acme 12 oz - Lids", "Acme 2 in - Tee", "Acme 2 in - Cap"],
    ],
    ["goods that share only a count", ["Acme Shop 12CT - Lighter", "Acme Shop 12CT - Grinder"]],
    [
      "goods that share only a pack",
      ["Acme Shop 12 Pack - Lighter", "Acme Shop 12 Pack - Grinder"],
    ],
    [
      "goods that share only a price",
      ["Acme Shop $9.99 12CT - Lighter", "Acme Shop $9.99 12CT - Grinder"],
    ],
    [
      "names with no dash",
      [
        "Acme Bar 15K Mint 5CT",
        "Acme Bar 15K Ice 5CT",
        "Acme Bar 15K X Mint 5CT",
        "Acme Bar 15K X Ice 5CT",
      ],
    ],
    ["a name that starts with the dash", [" - Mint 5K", " - Lime 5K"]],
    ["an empty flavor", ["Acme Pod 30K - ", "Acme Bar 30K - "]],
    ["the product without a flavor beside one", ["Acme Pod 30K 5CT", "Acme Pod 30K 5CT - Mint"]],
  ])("never joins %s", (_case, names) => {
    expect(rows(...names)).toEqual([]);
  });

  // the first of each pair counts with "- Lime Large" or "- Lime" only if every word it adds is known
  it.each([
    ["Mint XL's", "Lime L's"],
    ["Mint Larges", "Lime Mediums"],
    ["Mint XLs", "Lime Ls"],
    ["Mint XLs", "Lime"],
    ["Mini's Mint", "Lime"],
    ["Mint X-L’s", "Lime X-S’s"],
    ["Mint Lge", "Lime Mdm"],
    ["Mint Grande", "Lime Mediano"],
    ["Mint Pequeño", "Lime"],
    ["Mint One Size", "Lime"],
    ["Mint Jumbo", "Lime King"],
    ["Mint 2XL", "Lime XL"],
    ["Mint X-Large", "X Lime Large"],
    ["Extra Small Mint", "Extra Lime Small"],
    ["Mint 10", "10 Lime"],
    ["L-Mint", "M-Mint"],
    ["Extra L-Theanine", "XL Mango"],
    ["Mint ♂", "Mint ♀"],
    ["Turbo Mint", "Lime"],
    ["Turbo Mint", "Turbo Lime"],
    ["Hot Cups", "Lids"],
    ["Red Label", "Black Label"],
    ["Green", "Pink"],
    ["Black Large", "Blue Large"],
  ])("a word RouteFlow doesn't know keeps a line apart: %s and %s", (a, b) => {
    expect(rows(`Acme Pod 30K - ${a}`, `Acme Pod 30K - ${b}`)).toEqual([]);
  });

  it("holds for words nobody has thought of", () => {
    fc.assert(
      fc.property(fc.string({ unit: "grapheme", minLength: 1, maxLength: 8 }), (word) => {
        const [made] = rows(`Acme Pod 30K - Mint q${word}`, "Acme Pod 30K - Lime");
        expect(made).toBeUndefined();
      }),
    );
  });

  it.each([
    ["Mint", "Blue Razz"],
    ["Cotton Candy", "Peach/Mango"],
    ["Green Apple", "Mint & Lime"],
  ])("counts plain flavors together: %s and %s", (a, b) => {
    expect(rows(`Acme Pod 30K - ${a}`, `Acme Pod 30K - ${b}`)).toEqual([["Acme Pod 30K", "3 pcs"]]);
  });

  it("counts one size of two flavors together, typed the same way", () => {
    expect(rows("Acme Pod 30K - Mint Large", "Acme Pod 30K - Green Apple LARGE")).toEqual([
      ["Acme Pod 30K - LARGE", "3 pcs"],
    ]);
  });

  it("reads one start through its spelling, one model, and a size of its own", () => {
    expect(rows("Acme Pod 30K 5-CT - Mint", "ACME POD (30K) 5 CTS - S’MORES")).toEqual([
      ["Acme Pod 30K 5-CT", "3 pcs"],
    ]);
    expect(rows("Acme Pod 30K - Pro Mint", "Acme Pod 30K - Pro Lime")).toEqual([
      ["Acme Pod 30K - PRO", "3 pcs"],
    ]);
    expect(rows("Acme Pod 30K - Mint", "Acme Pod 30K - Lime", "Acme Pod 30K - Kiwi Large")).toEqual(
      [
        ["Acme Pod 30K", "3 pcs"],
        ["Acme Pod 30K - Kiwi Large", "3 pcs"],
      ],
    );
    expect(rows("Acme Pod 30K Larges - Mint", "Acme Pod 30K Mediums - Lime")).toEqual([]);
  });

  it("5/8 is not 5-8", () => {
    expect(rows("Acme Pod Hose 5/8 2X - Mint", "Acme Pod Hose 5-8 2X - Lime")).toEqual([]);
  });
});

describe("summarizeByProduct (W-2719): real families", () => {
  const pod = { id: "fam", name: "Acme Pod 30K 5ct" };
  const twin = { id: "fam2", name: "Acme Pod 30K 5CT" };

  it("counts a linked flavor under its parent, whatever the names say", () => {
    const parent = { id: "fam", name: "Acme Jar" };
    const a = product("Acme Pod 30K 5-CT - Mint", parent);
    expect(rows(a, product("Acme Bar 15K - Lime", parent))).toEqual([["Acme Jar", "3 pcs"]]);
  });

  it("an unlinked flavor joins the one real family of its name", () => {
    expect(rows(product("Mint", pod), product("Lime", pod), "Acme Pod 30K 5-CT - Grape")).toEqual([
      ["Acme Pod 30K 5ct", "6 pcs"],
    ]);
  });

  it("another version never joins the real family of its name", () => {
    const pro = "Acme Pod 30K 5ct - Pro Mint";
    expect(rows(product("Mint", pod), product("Lime", pod), pro)).toEqual([
      ["Acme Pod 30K 5ct", "3 pcs"],
      [pro, "3 pcs"],
    ]);
  });

  it("a family's row says so too when an unlinked flavor beside it holds a word not known", () => {
    const beside = ["Acme Pod 30K 5-CT - Moon Mist", "Acme Bar 30K 5-CT - Moon Mist"];
    const sold = lines(product("Mint", pod), product("Lime", pod), ...beside);
    const names = summarizeByProduct(sold, (l) => l.p).map((r) => r.name);
    // the count is one piece: a narrow receipt wraps in front of it, never inside
    expect(names).toEqual(["Acme Pod 30K 5ct (2\u00a0of\u00a03\u00a0lines)", ...beside]);
  });

  it("an unlinked product with the family's very name is counted in it", () => {
    const family = [product("Mint", pod), product("Lime", pod)];
    expect(rows(...family, "Acme Pod 30K 5ct")).toEqual([["Acme Pod 30K 5ct", "6 pcs"]]);
  });

  it("two real families of one name: the unlinked flavors join neither", () => {
    const names = ["Acme Pod 30K 5-CT - Grape", "Acme Pod 30K 5-CT - Kiwi"];
    expect(rows(product("Mint", pod), product("Lime", twin), ...names)).toEqual([
      ["Acme Pod 30K 5ct", "1 pc"],
      ["Acme Pod 30K 5CT", "2 pcs"],
      ["Acme Pod 30K 5-CT", "7 pcs"],
    ]);
  });

  it("a parent sold beside its linked flavor stays with it, not with products named alike", () => {
    const parent = { ...product("Acme Pod 30K - Kit"), id: "fam" };
    const mint = product("Mint", { id: "fam", name: parent.name });
    const alike = ["Acme Pod 30K - Kiwi", "Acme Pod 30K - Lime"];
    expect(rows(mint, parent, ...alike)).toEqual([
      ["Acme Pod 30K - Kit", "3 pcs"],
      ["Acme Pod 30K", "7 pcs"],
    ]);
  });
});

describe("summarizeByProduct (W-2719): the list is whole or not there", () => {
  const two = ["Acme Pod 30K 5-CT - Mint", "Acme Pod 30K 5-CT - Lime"];

  it("a product that was not read, or its parent, hides the list", () => {
    expect(rows(...two, undefined)).toEqual([]);
    expect(rows(...two, { id: "x", name: "Lime", parentProductId: "fam" })).toEqual([]);
  });

  it("a product read without its name never throws and never groups, and its parent still counts it", () => {
    const nameless = { ...product("x"), name: undefined as unknown as string };
    expect(rows(...two, nameless)).toEqual([]);
    expect(rows({} as FamilyProduct, ...two)).toEqual([]);
    const linked = { ...nameless, parentProductId: "fam", parent: { name: "Acme Tea" } };
    expect(rows(linked, product("Lime", { id: "fam", name: "Acme Tea" }))).toEqual([
      ["Acme Tea", "3 pcs"],
    ]);
  });

  it("a product whose name was cleared keeps its own blank row, and never groups", () => {
    const blank = (id: string) => ({ ...product(id), name: "" });
    const pod = { id: "fam", name: "Acme Pod" };
    expect(rows(product("Mint", pod), product("Lime", pod), blank("x"), blank("y"))).toEqual([
      ["Acme Pod", "3 pcs"],
      ["", "3 pcs"],
      ["", "4 pcs"],
    ]);
  });

  it.each([
    ["a barcode", "012345678905", "998877665544"],
    ["a barcode and a cleared name", "012345678905", ""],
    ["marks", "***", "---"],
    ["a barcode and a count", "UPC 012345678905 5CT", "UPC 998877665544 5CT"],
  ])("a family named only by %s takes in no other product", (_case, family, name) => {
    const pod = { id: "fam", name: family };
    const other = { ...product("x"), name };
    expect(rows(product("Mint", pod), product("Lime", pod), other)).toEqual([
      [family, "3 pcs"],
      [name, "3 pcs"],
    ]);
  });

  it("products named only by a barcode never group", () => {
    expect(rows("012345678905", "998877665544")).toEqual([]);
  });

  it("a line with no product is in Other lines, and the rows add up to the line count", () => {
    const sold = lines(...two, null, "Acme Tray");
    const out = summarizeByProduct(sold, (l) => l.p);
    expect(out.map((r) => r.name)).toEqual(["Acme Pod 30K 5-CT", "Acme Tray", "Other lines"]);
    expect(out.reduce((s, r) => s + r.lines, 0)).toBe(summarizeLineCounts(sold).lines);
  });

  it("the family price offer and the edit policy still read no names", () => {
    expect(two.map((n) => productFamily(product(n))?.key)).toEqual(two);
  });
});
