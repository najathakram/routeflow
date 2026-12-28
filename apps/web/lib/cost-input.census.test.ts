/** @jest-environment node */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * W-3298 census: a person types a cost in one place, `UnitCostInput`, so the figure always goes with its size. Every web
 * file with its own cost field, or that sends a cost it was handed, is listed here with the item that owns it. A new one
 * fails; a listed file that moved to `UnitCostInput` fails until its row goes.
 */
const ALLOW: Record<string, string> = {
  // purchase orders: a line already has its own quantity unit; the W-3248 decision leaves them as they are
  "app/(dashboard)/inventory/_components/PurchaseOrderLinesTable.tsx": "W-3248",
  "app/(dashboard)/inventory/_components/PurchaseOrdersCreateModal.tsx": "W-3248",
  // supplier bills: their own unit switch is W-2213
  "app/(dashboard)/vendor-bills/[id]/page.tsx": "W-2213",
  "app/(dashboard)/vendor-bills/page.tsx": "W-2213",
  "components/ScanInvoiceModal.tsx": "W-2213",
  // the create doors: W-3248 PR 2b
  "components/BatchItemReviewModal.tsx": "W-3248 PR 2b",
  "components/InlineCreateProductModal.tsx": "W-3248 PR 2b",
  "components/ProductCreateModal.tsx": "W-3248 PR 2b",
  "components/family/CreateFamilyModal.tsx": "W-3248 PR 2b",
  "components/family/FamilyVariantsGrid.tsx": "W-3248 PR 2b",
  // the stock doors: W-3248 PR 5
  "app/(dashboard)/inventory/_components/QuickRestockModal.tsx": "W-3248 PR 5",
  "components/VariantSplitModal.tsx": "W-3248 PR 5",
  "components/inventory/StockCountReviewModal.tsx": "W-3248 PR 5",
};

const ROOT = path.join(__dirname, "..");
const files = ["app", "components"].flatMap((dir) =>
  readdirSync(path.join(ROOT, dir), { recursive: true, encoding: "utf8" })
    .map((f) => `${dir}/${f.replace(/\\/g, "/")}`)
    .filter((f) => f.endsWith(".tsx") && !/\.(test|spec)\.tsx$/.test(f)),
);

/** A cost field (`...Cost: e.target.value`, `setCost(e.target.value)`, a "standardCost" form field) or a cost handed on. */
const FIELD = [
  /\b(unitCost|standardCost|averageCost|cost)"?\s*[:,]\s*e\.target\.value/,
  /\bset\w*Costs?\([^;]{0,60}e\.target\.value/,
  /onChange\w*Cost\(/,
  /field: "standardCost"|"standardCost",\s*showErrors/,
  /standardCost: String\(|initialCost=\{/,
];
const takesACost = (src: string) => FIELD.some((re) => re.test(src));

describe("web cost fields (W-3298)", () => {
  const own = files.filter(
    (f) =>
      f !== "components/UnitCostInput.tsx" && takesACost(readFileSync(path.join(ROOT, f), "utf8")),
  );

  it("every file that takes a cost uses UnitCostInput, or is listed with its item", () => {
    const loose = own.filter(
      (f) => !readFileSync(path.join(ROOT, f), "utf8").includes("<UnitCostInput"),
    );
    expect(loose.sort()).toEqual(Object.keys(ALLOW).sort());
  });

  it("Set cost and bulk Set cost use it", () => {
    for (const f of ["SetCostModal", "BulkSetCostModal"]) {
      expect(readFileSync(path.join(ROOT, `components/${f}.tsx`), "utf8")).toContain(
        "<UnitCostInput",
      );
    }
  });
});
