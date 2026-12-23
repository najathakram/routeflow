import { unitWords } from "@routeflow/pricing";
import type { ListKitColumn } from "@/components/list-kit/useListKit";

const UW = unitWords();

/**
 * The products list's columns, in order (W-2863), for the table and the grid card. Every header word is here: a new
 * column or label goes in this list, so the business can hide it. `badges` (in the name cell) and `noCost` (the "No
 * cost set" chip, which stands beside the name when Avg cost is hidden) are labels without a header. Product tells one
 * row from the next and always shows. The tier labels are the defaults; the picker shows the business's own.
 */
export const PRODUCT_COLUMNS: readonly ListKitColumn[] = [
  { id: "name", label: "Product", hideable: false },
  { id: "badges", label: "Badges", hideable: true },
  { id: "sku", label: "SKU / Barcode", hideable: true },
  { id: "category", label: "Category", hideable: true },
  { id: "section", label: "Type", hideable: true },
  { id: "unit", label: "Unit", hideable: true },
  { id: "pricePerUnit", label: "Price", hideable: true },
  { id: "averageCost", label: "Avg cost", hideable: true },
  { id: "noCost", label: "No cost set", hideable: true },
  { id: "unitsPerBox", label: `${UW.base.other} per ${UW.pack.lower}`, hideable: true },
  { id: "priceTier2", label: "T2", hideable: true },
  { id: "priceTier3", label: "T3", hideable: true },
  { id: "priceTier4", label: "T4", hideable: true },
  { id: "priceTier5", label: "T5", hideable: true },
  { id: "msrp", label: "MSRP", hideable: true },
  { id: "currentStock", label: "Stock", hideable: true },
];
