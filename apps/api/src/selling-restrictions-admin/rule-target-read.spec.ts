import { ruleTargetName } from "./rule-target-read";

/** W-3743: a rule names a product by the one name rule. The SQL twin is checked in rule-targets-admin.db.spec.ts. */
describe("ruleTargetName", () => {
  const parent = { name: "Acme Bar" };
  const flavor = { parentProductId: "fam-1", parent, nameIsWhole: false };

  it.each([
    ["a short flavor", { ...flavor, name: "Mint", variantName: "Mint" }, "Acme Bar - Mint"],
    [
      "a flavor with no flavor text",
      { ...flavor, name: "Mint", variantName: "" },
      "Acme Bar - Mint",
    ],
    [
      "a name that already starts with the family",
      { ...flavor, name: "Acme Bar - Mint", variantName: "Mint" },
      "Acme Bar - Mint",
    ],
    [
      "a marked name after the family was renamed",
      { ...flavor, name: "Acme Bar 15K - Mint", variantName: "Mint", nameIsWhole: true },
      "Acme Bar 15K - Mint",
    ],
    [
      "a product without a family",
      {
        name: "Acme Cola",
        variantName: null,
        parentProductId: null,
        parent: null,
        nameIsWhole: false,
      },
      "Acme Cola",
    ],
  ])("%s", (_label, product, expected) => {
    expect(ruleTargetName(product)).toBe(expected);
  });
});
