import { displayProductName } from "@/lib/product-display";
import {
  poSelectOptions,
  rowMetaById,
} from "@/app/(dashboard)/inventory/_components/po-scan-lines";
import { totalsProduct } from "./totals-product";

/** W-3743: an object built by hand keeps the mark, so a complete name isn't built again. */
const marked = {
  id: "p1",
  name: "Acme Bar 15K - Mint",
  variantName: "Mint",
  nameIsWhole: true,
  kind: "VARIANT",
  parentProductId: "fam-1",
};
const family = { id: "fam-1", name: "Acme Bar 20K", kind: "FAMILY", parentProductId: null };
const short = { ...marked, id: "p2", name: "Lime", variantName: "Lime", nameIsWhole: false };

describe("a flavor with a complete name", () => {
  it("shows it in the purchase order's product list; a short one still gets its family", () => {
    const rows = [family, marked, short];
    expect(poSelectOptions(rows, rowMetaById(rows)).map((o) => o.label)).toEqual([
      "Acme Bar 15K - Mint",
      "Acme Bar 20K - Lime",
    ]);
  });

  it("keeps it in the count by product; a short one still gets its family", () => {
    const parent = { name: family.name };
    expect(displayProductName(totalsProduct({ ...marked, parent })!)).toBe("Acme Bar 15K - Mint");
    expect(displayProductName(totalsProduct({ ...short, parent })!)).toBe("Acme Bar 20K - Lime");
  });
});
