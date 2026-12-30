import {
  displayProductName,
  PRODUCT_NAME_SEPARATOR as SHARED_SEPARATOR,
} from "../../../../packages/types/api/product-name";
import { productDisplayName, PRODUCT_NAME_SEPARATOR } from "./product-display-name";

/**
 * SA-1216 parity: the api twin `productDisplayName` and the shared `displayProductName`
 * (`@routeflow/types`, used by web and mobile) are one rule. The api cannot runtime-import the
 * package (its dist runs plain node), so it keeps a twin; this spec runs one case table through both
 * and fails the moment they disagree (SA-1211 A4).
 */
const whole = (name: string, variantName: string | null) => ({
  name,
  variantName,
  parentProductId: "fam-1",
  nameIsWhole: true,
});

const CASES: ReadonlyArray<{
  label: string;
  product: {
    name: string;
    variantName?: string | null;
    parentProductId?: string | null;
    nameIsWhole?: boolean;
  };
  parentName: string | null;
  expected: string;
}> = [
  { label: "standalone", product: { name: "Acme Cola" }, parentName: null, expected: "Acme Cola" },
  {
    label: "variant with its parent",
    product: { name: "Blueberry", variantName: "Blueberry", parentProductId: "fam-1" },
    parentName: "Acme Vape",
    expected: "Acme Vape - Blueberry",
  },
  {
    label: "variant with no parent name",
    product: { name: "Blueberry", variantName: "Blueberry", parentProductId: "fam-1" },
    parentName: null,
    expected: "Blueberry",
  },
  {
    label: "legacy row already prefixed",
    product: { name: "Acme Vape - Blueberry", parentProductId: "fam-1" },
    parentName: "Acme Vape",
    expected: "Acme Vape - Blueberry",
  },
  {
    label: "empty variant name falls back to the stored name",
    product: { name: "Blueberry", variantName: "  ", parentProductId: "fam-1" },
    parentName: "Acme Vape",
    expected: "Blueberry",
  },
  {
    label: "prefix match is case-insensitive",
    product: { name: "acme vape - Blueberry", parentProductId: "fam-1" },
    parentName: "Acme Vape",
    expected: "acme vape - Blueberry",
  },
  // W-3743: a product marked `nameIsWhole` shows its stored name, whatever its family is called.
  {
    label: "marked: the whole stored name",
    product: whole("Acme Bar 15K 5CT China - Mint", "Mint"),
    parentName: "Acme Bar 15K 5CT",
    expected: "Acme Bar 15K 5CT China - Mint",
  },
  {
    label: "marked, the family has another name now",
    product: whole("Acme Bar 15K 5CT China - Mint", "Mint"),
    parentName: "Acme Bar 20K",
    expected: "Acme Bar 15K 5CT China - Mint",
  },
  {
    label: "marked, the family's name was not read",
    product: whole("Acme Bar 15K 5CT China - Mint", "Mint"),
    parentName: null,
    expected: "Acme Bar 15K 5CT China - Mint",
  },
  {
    label: "marked, no flavor stored",
    product: whole("Acme Bar 15K 5CT China - Mint", null),
    parentName: "Acme Bar 20K",
    expected: "Acme Bar 15K 5CT China - Mint",
  },
  {
    label: "marked, but the name is only the flavor (case and spaces ignored)",
    product: whole("cool  Mint ", "Cool Mint"),
    parentName: "Acme Bar",
    expected: "Acme Bar - Cool Mint",
  },
];

describe("product display name parity (api twin vs @routeflow/types)", () => {
  it("shares one separator", () => {
    expect(PRODUCT_NAME_SEPARATOR).toBe(SHARED_SEPARATOR);
  });

  it.each(CASES)("$label", ({ product, parentName, expected }) => {
    const shared = displayProductName({
      ...product,
      parent: parentName ? { name: parentName } : null,
    });
    expect(shared).toBe(expected);
    expect(productDisplayName({ nameIsWhole: false, ...product }, parentName)).toBe(shared);
  });
});
