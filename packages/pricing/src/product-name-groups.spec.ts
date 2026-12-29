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
  summarizeByProduct(lines(...products), (l) => l.p).map((r) => [r.name, r.headline]);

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

  it("never mixes the models of one brand, and still groups one whose number is not a size", () => {
    const models = ["ACME BAR PULSE 15K 5CT", "ACME BAR PULSE X 25K 5CT", "ACME BAR PULSE 2 5CT"];
    const sold = ["MINT", "ICE"].flatMap((flavor) => models.map((m) => `${m} - ${flavor}`));
    expect(rows(...sold)).toEqual([
      ["ACME BAR PULSE 15K 5CT", "5 pcs"],
      ["ACME BAR PULSE X 25K 5CT", "7 pcs"],
      ["ACME BAR PULSE 2 5CT", "9 pcs"],
    ]);
  });

  it("cuts at the last dash", () => {
    expect(rows("Acme - Pod 30K - Mint", "Acme - Pod 30K - Lime")).toEqual([
      ["Acme - Pod 30K", "3 pcs"],
    ]);
  });

  it.each([
    [
      "the flavor in the middle",
      [
        "Acme Bar 35K Mint 5-CT",
        "Acme Bar 35K Blue Ice 5-CT",
        "Acme Bar 35K Grape 5-CT UPC:- 012345678905",
      ],
      "Acme Bar 35K 5-CT",
    ],
    [
      "one with no flavor at all",
      [
        "Acme Tabs $39.99 75mg 10ct Grape Jar",
        "Acme Tabs $39.99 75mg 10ct Lime Jar",
        "Acme Tabs $39.99 75mg 10ct Jar",
      ],
      "Acme Tabs $39.99 75mg 10ct Jar",
    ],
  ])("three names with no dash: %s", (_case, names, name) => {
    expect(rows(...names)).toEqual([[name, "6 pcs"]]);
  });

  it.each([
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
    ["a strength after the dash", ["Acme Bar 5CT - 3MG", "Acme Bar 5CT - 6MG"]],
    ["X and X+", ["Acme X 25K - Mint", "Acme X+ 25K - Mint"]],
    ["a whole brand", ["Acme - Rose 100ML", "Acme - Oud 100ML"]],
    ["two names with no dash", ["Acme Gold 45 Ultra 12ct", "Acme Gold 45 Red 12ct"]],
    ["a name that starts with the dash", [" - Mint 5CT", " - Lime 5CT"]],
    ["an empty flavor", ["Acme Pod 30K - ", "Acme Bar 30K - "]],
    ["the product without a flavor beside one", ["Acme Pod 30K 5CT", "Acme Pod 30K 5CT - Mint"]],
  ])("never joins %s", (_case, names) => {
    expect(rows(...names)).toEqual([]);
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

  it("two real families of one name: the unlinked flavors join neither", () => {
    const names = ["Acme Pod 30K 5-CT - Grape", "Acme Pod 30K 5-CT - Kiwi"];
    expect(rows(product("Mint", pod), product("Lime", twin), ...names)).toEqual([
      ["Acme Pod 30K 5ct", "1 pc"],
      ["Acme Pod 30K 5CT", "2 pcs"],
      ["Acme Pod 30K 5-CT", "7 pcs"],
    ]);
  });

  it("a parent sold beside its linked flavor stays with it, not with products named alike", () => {
    const parent = { ...product("Acme Pod 30K 5ct"), id: "fam" };
    const alike = ["Acme Pod 30K Kiwi 5ct", "Acme Pod 30K Lime 5ct"];
    expect(rows(product("Mint", pod), parent, ...alike)[0]).toEqual(["Acme Pod 30K 5ct", "3 pcs"]);
  });
});

describe("summarizeByProduct (W-2719): the list is whole or not there", () => {
  const two = ["Acme Pod 30K 5-CT - Mint", "Acme Pod 30K 5-CT - Lime"];

  it("a product that was not read, or its parent, hides the list", () => {
    expect(rows(...two, undefined)).toEqual([]);
    expect(rows(...two, { id: "x", name: "Lime", parentProductId: "fam" })).toEqual([]);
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
