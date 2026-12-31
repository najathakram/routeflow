import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { displayProductName, nameInFamily } from "@/lib/product-display";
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

/**
 * Census: a place that writes `variantName ?? name` by itself shows two flavors of one label as the same text. It asks
 * `nameInFamily` or `displayProductName` instead. Fields that hold the flavor itself (an edit form) are the exceptions.
 */
describe("every staff place asks the one name rule", () => {
  const FLAVOR_FIELDS = ["components/family/FamilyVariantsEditor.tsx"];
  const root = join(__dirname, "..");
  const OWN_RULE = /variantName\s*(?:\?\?|\|\|)\s*\(?\w+\??\.name\b/;

  it("no page builds a flavor's name itself", () => {
    const own = ["app", "components", "lib"]
      .flatMap((dir) =>
        readdirSync(join(root, dir), { recursive: true, encoding: "utf8" }).map(
          (f) => `${dir}/${f.replace(/\\/g, "/")}`,
        ),
      )
      .filter((f) => /\.tsx?$/.test(f) && !/\.test\./.test(f))
      .filter((f) => OWN_RULE.test(readFileSync(join(root, f), "utf8")));
    expect(own.sort()).toEqual(FLAVOR_FIELDS);
  });

  it("the scan window's split and the supplier bill page use the rule", () => {
    const read = (f: string) => readFileSync(join(root, f), "utf8");
    expect(read("components/ScanInvoiceModal.tsx")).toContain("nameInFamily(");
    const bill = read("app/(dashboard)/vendor-bills/[id]/page.tsx");
    expect(bill).toContain("displayProductName(");
    expect(bill).not.toMatch(/item\.product\??\.name/);
  });

  it("inside a family: a complete name whole, an old short one as its flavor", () => {
    expect(nameInFamily({ ...marked, name: "Acme Bar - China - Mint" })).toBe(
      "Acme Bar - China - Mint",
    );
    expect(nameInFamily({ ...short, parent: { name: "Acme Bar 20K" } })).toBe("Lime");
  });
});
