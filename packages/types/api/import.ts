// ─── CSV import column alias registry (B858/B859, FIX1 — cause-ruling.md §2.A / SA-284) ──────
//
// Single source of truth for the CANONICAL display header + alias list per importable field,
// shared between `apps/api/src/import/import-columns.ts` (which attaches parsers/gates to each
// entry) and the web help text that documents accepted column headers. apps/api may not
// value-import this package at runtime, so it keeps a mirror (import-column-aliases.ts) pinned
// deep-equal to these lists by import-column-aliases.spec.ts — the two surfaces cannot drift.
//
// No `averageCost` entry — the ledger seeds it (SA-136); an "Average Cost" column header must
// resolve to nothing (see PRODUCT_IMPORT_COLUMNS below and import-columns.spec.ts P4/P5).

export interface ImportColumnAlias {
  /** Internal field name the header resolves to (e.g. "pricePerUnit"). */
  field: string;
  /** Canonical display header shown in web help text / error messages. */
  canonical: string;
  /** All header spellings (including `canonical`) that resolve to this field. */
  aliases: string[];
}

export const PRODUCT_IMPORT_COLUMNS: ImportColumnAlias[] = [
  { field: "name", canonical: "Item Name", aliases: ["Item Name", "Name", "Product Name"] },
  { field: "sku", canonical: "SKU", aliases: ["SKU", "Item Code"] },
  { field: "barcode", canonical: "Barcode", aliases: ["Barcode", "UPC", "EAN"] },
  { field: "unit", canonical: "Unit", aliases: ["Unit", "Usage Unit", "UOM"] },
  {
    field: "pricePerUnit",
    canonical: "Rate",
    aliases: ["Rate", "Sales Rate", "Price", "Sales Price", "Selling Price", "Price per unit"],
  },
  {
    field: "priceTier2",
    canonical: "Price Tier 2",
    aliases: ["Price Tier 2", "Tier 2 Price"],
  },
  {
    field: "priceTier3",
    canonical: "Price Tier 3",
    aliases: ["Price Tier 3", "Tier 3 Price"],
  },
  {
    field: "priceTier4",
    canonical: "Price Tier 4",
    aliases: ["Price Tier 4", "Tier 4 Price"],
  },
  {
    field: "priceTier5",
    canonical: "Price Tier 5",
    aliases: ["Price Tier 5", "Tier 5 Price"],
  },
  {
    field: "unitsPerBox",
    canonical: "Units Per Box",
    aliases: ["Units Per Box", "Pack Size", "Case Qty", "Units/Box", "Units per case"],
  },
  { field: "category", canonical: "Category", aliases: ["Category", "Item Category"] },
  {
    field: "description",
    canonical: "Description",
    aliases: ["Description", "Item Description"],
  },
  {
    field: "standardCost",
    canonical: "Cost",
    aliases: ["Cost", "Purchase Rate", "Standard Cost", "Purchase Price"],
  },
  {
    field: "costPerBox",
    canonical: "Cost per box",
    aliases: [
      "Cost per box",
      "Box Cost",
      "Case Cost",
      "Cost per case",
      "Pack Cost",
      "Cost per pack",
      "Cost/Box",
      "Cost (per box)",
    ],
  },
  {
    field: "pieceCost", // read only when the row has no other cost
    canonical: "Cost (per piece)",
    aliases: ["Cost (per piece)", "Cost per piece", "Piece Cost"],
  },
  { field: "msrp", canonical: "MSRP", aliases: ["MSRP", "Retail Price"] },
  { field: "isTobacco", canonical: "Tobacco", aliases: ["Tobacco", "Is Tobacco"] },
  {
    field: "reorderPoint",
    canonical: "Reorder Point",
    aliases: ["Reorder Point", "Reorder Level"],
  },
  { field: "reorderQty", canonical: "Reorder Qty", aliases: ["Reorder Qty"] },
  // SA-823 (row 655): the optional family columns. `id` is the product id from the products export (the stable key
  // a Family cell needs); `family` names the family to group the row under; `variantName` is the label it carries.
  { field: "id", canonical: "Product ID", aliases: ["Product ID", "RouteFlow ID"] },
  {
    field: "family",
    canonical: "Family",
    aliases: ["Family", "Family Name", "Family / Variant of (parent product name)"],
  },
  {
    field: "variantName",
    canonical: "Variant Name",
    aliases: ["Variant Name", "Variant", "Variant Label"],
  },
];

export const CUSTOMER_IMPORT_COLUMNS: ImportColumnAlias[] = [
  {
    field: "businessName",
    canonical: "Customer Name",
    aliases: ["Customer Name", "Display Name", "Company Name"],
  },
  { field: "zohoContactId", canonical: "Customer ID", aliases: ["Customer ID", "Contact ID"] },
  {
    field: "defaultPaymentTerms",
    canonical: "Payment Terms",
    aliases: ["Payment Terms", "Terms"],
  },
  {
    field: "pricingTier",
    canonical: "Pricing Tier",
    aliases: ["Pricing Tier", "Price Tier", "Tier"],
  },
  { field: "creditLimit", canonical: "Credit Limit", aliases: ["Credit Limit"] },
  { field: "isTaxExempt", canonical: "Tax Exempt", aliases: ["Tax Exempt"] },
  { field: "taxId", canonical: "Tax ID", aliases: ["Tax ID", "Tax Number", "EIN"] },
  {
    field: "tobaccoLicenseNo",
    canonical: "Tobacco Licence No",
    aliases: ["Tobacco Licence No", "Tobacco License No", "Tobacco Licence"],
  },
  {
    field: "tobaccoLicenseExpiry",
    canonical: "Tobacco Licence Expiry",
    aliases: ["Tobacco Licence Expiry", "Tobacco License Expiry"],
  },
  {
    field: "deliveryWindowStart",
    canonical: "Delivery Window Start",
    aliases: ["Delivery Window Start"],
  },
  {
    field: "deliveryWindowEnd",
    canonical: "Delivery Window End",
    aliases: ["Delivery Window End"],
  },
  { field: "smsConsent", canonical: "SMS Consent", aliases: ["SMS Consent"] },
  { field: "waConsent", canonical: "WhatsApp Consent", aliases: ["WhatsApp Consent"] },
];

/** Customer headers the contacts import reads by name, outside the alias list above. */
export const CUSTOMER_IMPORT_LITERAL_HEADERS: string[] = [
  "Phone",
  "MobilePhone",
  "Email",
  "First Name",
  "Last Name",
  "Billing Address",
  "Billing City",
  "Billing State",
  "Billing Code",
  "Shipping Address",
  "Shipping City",
  "Shipping State",
  "Shipping Code",
  "Notes",
];

/** What a download template carries: the columns the importer accepts, and nothing typed by hand. */
export const PRODUCT_IMPORT_TEMPLATE_HEADERS: string[] = PRODUCT_IMPORT_COLUMNS.filter(
  (c) => c.field !== "standardCost", // still read; the template asks with the clearer "Cost (per piece)"
).map((c) => c.canonical);
export const CUSTOMER_IMPORT_TEMPLATE_HEADERS: string[] = [
  ...CUSTOMER_IMPORT_COLUMNS.map((c) => c.canonical),
  ...CUSTOMER_IMPORT_LITERAL_HEADERS,
];

/**
 * B1562 PR-1 (import-stock decision 2026-12-02, Q2-O2): the stock levels import's columns. A row finds its product by
 * Product ID, then SKU, then barcode, then name. Exactly one stock column per file; `Available for Sale` and
 * `Committed` are not stock (they are not aliases). Figures are pieces.
 */
export const INVENTORY_IMPORT_COLUMNS: ImportColumnAlias[] = [
  { field: "id", canonical: "Product ID", aliases: ["Product ID", "RouteFlow ID"] },
  { field: "name", canonical: "Item Name", aliases: ["Item Name", "Name", "Product Name"] },
  { field: "sku", canonical: "SKU", aliases: ["SKU", "Item Code"] },
  { field: "barcode", canonical: "Barcode", aliases: ["Barcode", "UPC", "EAN"] },
  {
    field: "stock",
    canonical: "Closing Stock",
    aliases: [
      "Closing Stock",
      "Closing Qty",
      "Stock",
      "Stock On Hand",
      "Quantity On Hand",
      "Qty On Hand",
      "On Hand",
      "Current Stock",
    ],
  },
];

/** One row of a stock levels import plan; the preview (`dryRun`) and the commit return the same shape. */
export interface InventoryImportRow {
  /** The row's line in the file (the header is line 1). */
  row: number;
  /** What the file calls the item: its name, else its SKU, barcode or Product ID. */
  label: string;
  /** set = the stock moves (or moved); unchanged = the figure already matches; skipped / refused = nothing written. */
  status: "set" | "unchanged" | "skipped" | "refused";
  /** Why a row was skipped or refused; null otherwise. */
  reason: string | null;
  productId: string | null;
  /** The matched product's display name (a variant shows "Family - Variant"). */
  productName: string | null;
  kind: string | null;
  /** True when the matched product is inactive (owner box 1 pending: its stock is written as today). */
  inactive: boolean;
  /** Stock before (preview: as read now; commit: under the product lock), in pieces. */
  fromPieces: number | null;
  /** The file's figure, in pieces. */
  toPieces: number | null;
  /** Pieces in the product's pack (1 when it has none). */
  factor: number | null;
  /** The product's own unit names, for showing a figure in its words. */
  labels: { pack: string; piece: string } | null;
  /** The file's figure read as cases; null while every figure is pieces (PR-1). */
  cases: number | null;
  /** The new figure is over 10x the current one (only when the current one is above 0). */
  largeChange: boolean;
  /** Commit only: the stock moved between the preview and the commit (the file's figure was still written). */
  drift: string | null;
}

/** What a commit carries back from its preview for one row; a changed product, kind or pack refuses that row. */
export interface InventoryImportRowExpectation {
  row: number;
  productId: string;
  kind: string;
  factor: number;
  fromPieces: number;
}

export interface InventoryImportResult {
  dryRun: boolean;
  /** Stamped on every movement of a commit as `stock-import:<importId>`; null on a preview. */
  importId: string | null;
  updated: number;
  /** Always 0: an unmatched row is listed, never created (owner answer 1). */
  created: number;
  skipped: number;
  /** One line per skipped, refused or failed row ("label: reason"). */
  errors: string[];
  rows: InventoryImportRow[];
  /** Rows that matched no product, for the download. */
  unmatched: { row: number; label: string; reason: string }[];
}

/** Key columns the invoices, payments and expenses importers read by exact name (shown on those cards). */
export const LEGACY_IMPORT_KEY_COLUMNS = {
  invoices: [
    "Invoice Number",
    "Customer Name",
    "Invoice Date",
    "Item Name",
    "Quantity",
    "Item Price",
    "Total",
    "SKU",
    "Invoice Status",
  ],
  payments: ["Invoice Number", "Amount", "Mode", "Date"],
  expenses: ["Expense Category", "Total", "Expense Date"],
} as const;

/** SA-823 (row 655): the key a Family row matched its existing product by (`null` = a new variant is created). */
export type ImportFamilyMatchKey = "id" | "sku" | "barcode";

/** Per-row family detail on a product-import plan row (preview and apply return the same shape). */
export interface ImportFamilyRowInfo {
  matchedBy: ImportFamilyMatchKey | null;
  /** The family the row is grouped under. */
  name: string;
  /** `existing`: the family is already there. `new`: this import creates it. */
  state: "existing" | "new";
  /** The bare variant label the product will carry. */
  variantName: string;
  /** "{Family} - {Variant}", as the product reads everywhere. */
  displayName: string;
  /** The family the product leaves, when the row moves it between families. */
  movesFrom: string | null;
  /** Current stock of the matched product, shown for information (grouping moves no stock). */
  stock: number | null;
}

/** The header of a product-import preview / result for a file with Family columns. */
export interface ImportFamilySummary {
  familiesToCreate: { name: string; rows: number }[];
  /** Existing products that join a family (moves included). */
  grouped: number;
  /** New variants created under a family. */
  newVariants: number;
  moves: number;
  skipsByReason: { reason: string; count: number }[];
  /** Families this run created and then deactivated because none of their rows could be assigned (apply only). */
  deactivated: { name: string }[];
  /** Families this run created whose cleanup failed: they were NOT removed and need removing in the product editor (apply only). */
  cleanupFailed: { name: string }[];
}

/**
 * SA-1193 (B1377): what a gated product-import column needs. A file whose gated column the tenant lacks imports
 * without that column, and the result names it. A future gated column adds one value here and one copy key on the web.
 */
export const IMPORT_COLUMN_REQUIREMENT_VALUES = ["MSRP", "TOBACCO_DEALER", "FORECASTING"] as const;
export type ImportColumnRequirement = (typeof IMPORT_COLUMN_REQUIREMENT_VALUES)[number];

/** One header of the file that was not imported, as the file wrote it, and what it needs. */
export interface ImportSkippedColumn {
  column: string;
  requires: ImportColumnRequirement;
  /**
   * SA-1193 A1-2: the name the billing page shows for what it needs (the catalog name of its SKU), resolved by the
   * server once per import. Data only: the web puts it into its own fixed sentence.
   */
  label: string;
}

/**
 * W-2410: one import note. `text` says what the row did or will do, `next` says what to do about it and where
 * (message standard, line 1). The API also sends the joined `text + " " + next` in `warnings`, so an older web still reads it.
 */
export interface ImportNote {
  text: string;
  next: string;
}

/**
 * W-3297: how a products import reads the Cost column on boxed products. `box`: the cost of a box, except a figure nearer
 * the price of one piece (or with no price), which waits for its own answer. `piece`: as written. Not sent: as written,
 * and the question stays open.
 */
export type ImportCostIsPer = "box" | "piece";

/** W-3297: the products a person answered one by one: row number in the file -> what its Cost is for. */
export type ImportCostRowAnswers = Record<number, "box" | "piece">;

/** W-3297: one boxed product of the question and the cost this result saves for it, worked out by the server. */
export interface ImportCostRow {
  row: number;
  name: string;
  /** How its Cost was read. */
  per: "box" | "piece";
  /** The saved cost of one piece, and the same cost for a box. */
  piece: number;
  box: number;
  /** Its Cost looks like a box cost. */
  doubtful: boolean;
  /** Answered on its own (`ImportCostRowAnswers`), so the answer for the file doesn't move it. */
  chosen?: boolean;
  /** To check: the answer for the file saves a cost above the price, didn't turn it, or may have divided a piece cost. */
  different: boolean;
}

/** W-3297: set when a Cost in the file looks like the cost of a whole box. One per file; the import never waits for it. */
export interface ImportCostQuestion {
  /** The answer this result was made with. */
  answer?: ImportCostIsPer;
  /** Rows whose Cost looks like a box cost. */
  doubtful: number;
  /** Boxed rows with a Cost. More than `doubtful` = a mixed file. */
  boxed: number;
  /**
   * The first row that looks wrong: its Cost, the pieces in a box, and the price of a box. `turns`: "box" for the whole
   * file divides its Cost; else only the row's own answer does.
   */
  example: { cost: number; pack: number; price: number; turns: boolean };
  /** Every boxed row with a Cost: the ones to check first, then the furthest from their own price. */
  rows: ImportCostRow[];
}
