// W-2855: the columns a business hides on a list. A TENANT_ADMIN chooses on the list itself; the choice is stored
// once per business (SystemConfig `settings.listColumns.<list>`, a JSON array of hidden column ids), read with
// GET /settings (`listColumns`) by every staff screen and written by PATCH /settings/list-columns. DISPLAY ONLY:
// it never changes a permission, a sum, a search, a sort or an export.

/** Every list that has a column choice. The API keeps a runtime copy pinned equal by spec. */
export const BUSINESS_LIST_IDS = [
  "vendorBills",
  "orders",
  "invoices",
  "customers",
  "products",
  "suppliers",
  "creditNotes",
  "purchaseOrders",
  "returns",
  "payments",
] as const;
export type BusinessListId = (typeof BUSINESS_LIST_IDS)[number];

export const LIST_COLUMNS_MAX_HIDDEN = 40;
export const LIST_COLUMN_ID_MAX_LENGTH = 64;

/** What GET /settings answers as `listColumns`: the hidden column ids per list. */
export type ListColumnsHidden = Record<BusinessListId, string[]>;
