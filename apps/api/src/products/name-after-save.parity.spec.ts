import { displayProductName } from "../../../../packages/types/api/product-name";
import { nameAfterSave } from "../../../../packages/types/product-variant-name";
import { enterFamily, variantNameWrite } from "./product-variant-name";

/** W-3743: the line "Name will be: ..." on the pages is what the server stores and shows, for every kind of save. */
const FAMILY = "Acme Bar 20K";
const kept = { name: "Acme Bar 15K - Mint", variantName: "Mint", nameIsWhole: true };
const stored = {
  "a new product": null,
  "an old short one": { name: "Mint", variantName: "Mint", nameIsWhole: false },
  "a complete one": kept,
  "a complete one with the flavor inside": { ...kept, name: "Acme Mint Bar 15K" },
  "a complete one that is only its flavor": { ...kept, name: "Mint" },
  "a complete one without a flavor": { ...kept, variantName: null },
};
const alone = {
  "one that ends with the flavor": { name: "Acme Bar 15K 5CT - Mint", variantName: null },
  "one named like the flavor": { name: "Mint", variantName: null },
  "one with the family's name in front": { name: "Acme Bar 20K - Mint", variantName: null },
  "one that says its flavor and more": { name: "Acme Bar 20K - Mint 5ct", variantName: null },
  "one that has a flavor": { name: "Acme Gum", variantName: "Gum" },
};
const rows = [
  ...Object.entries(stored).map(
    ([label, row]) => [label, row && { ...row, parentProductId: "f" }] as const,
  ),
  ...Object.entries(alone).map(
    ([label, row]) =>
      [`joining: ${label}`, { ...row, nameIsWhole: false, parentProductId: null }] as const,
  ),
];
const FLAVORS = [
  "Mint",
  "Mint plain",
  "Acme Bar 15K - Mint",
  "",
  "Berry",
  "mint",
  "Acme Bar 20K - Berry",
  " Berry ",
];
const NAMES = [undefined, "Acme Pod - Mint", "Mint", "Acme Bar 20K - Acme Bar 20K - Pod"];

describe("nameAfterSave is what variantNameWrite stores, as people see it", () => {
  it.each(rows)("%s", (_label, row) => {
    for (const variantName of FLAVORS) {
      for (const name of NAMES) {
        // for a new or an old short product the pages send no name but the flavor
        if (name !== undefined && (!row || (row.parentProductId && !row.nameIsWhole))) continue;
        if (!row && !variantName) continue;
        const sent = { variantName: variantName.trim(), ...(name === undefined ? {} : { name }) };
        const asked = variantNameWrite(row, FAMILY, sent);
        const written = row && !row.parentProductId ? enterFamily(asked, FAMILY) : asked;
        const seen = displayProductName({ ...written, parent: { name: FAMILY } });
        expect([sent, nameAfterSave(row, FAMILY, { name, variantName })]).toEqual([sent, seen]);
        // a changed flavor goes as the name too (the check for a taken name runs on it): the same name
        if (name === undefined && row?.parentProductId && sent.variantName) {
          const both = variantNameWrite(row, FAMILY, { ...sent, name: sent.variantName });
          expect(displayProductName({ ...both, parent: { name: FAMILY } })).toBe(seen);
        }
      }
    }
  });
});
