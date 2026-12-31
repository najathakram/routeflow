import { LIST_SCREEN_IDS, listPrefKey } from "./list-screens";

/**
 * Per-user preference keys — the ONE declaration shared by api (allow-list), web and mobile.
 * `PATCH /users/me/preferences` rejects any key not listed here (SA-602a); a client writes
 * through `PREF.<name>` so a renamed or dropped key is a compile error, not a silent 400.
 */
export const PREF = {
  lowStockDigestEnabled: "lowStockDigestEnabled",
  /** W-2349: opt-out of the daily invoices-due email ("false" = off, absent = on). Read by the api's due-alert service. */
  invoiceDueDigestEnabled: "invoiceDueDigestEnabled",
  pushEnabled: "pushEnabled",
  staffOrderEmail: "staffOrderEmail",
  staffBuyerChangeEmail: "staffBuyerChangeEmail",
  /**
   * W-1443 (SA-1516): "send me a copy of invoices I email". The first OPT-IN email key: absent = OFF, only the
   * exact value "true" turns it on (the others above are opt-out, absent = on). Read by the api's
   * invoice-staff-copy.ts only.
   */
  invoiceEmailCopy: "invoiceEmailCopy",
  locale: "locale",
  billLastSupplierId: "bill.lastSupplierId",
  paymentLastMethod: "payment.lastMethod",
  ordersPosMode: "orders.posMode",
  /** IF-9b: rows per page on the Customers and Invoices lists, one of 10, 20, 50, 100 (list-page-size.ts). */
  customersPageSize: "list.customers.pageSize",
  invoicesPageSize: "list.invoices.pageSize",
  /** W-2143: the invoice list's last sort, "<column>:<asc|desc>" (the column is one the list can sort by). */
  invoicesSort: "list.invoices.sort",
  /** W-2344: the Products view, "grid" or "table"; the Suppliers view, "list" or "grid". */
  productsView: "list.products.view",
  suppliersView: "list.suppliers.view",
  /** IF-9b PR 2: Products (10, 20, 50, 100, 200) and a customer's invoice history (10, 20, 50, 100). */
  productsPageSize: "list.products.pageSize",
  customerInvoicesPageSize: "list.customerInvoices.pageSize",
  /** W-3824: the sort on a customer's Invoices tab, "<column>:<asc|desc>"; its own key, so it never re-sorts the Invoices list. */
  customerInvoicesSort: "list.customerInvoices.sort",
} as const;

type ListPrefKey = `list.${(typeof LIST_SCREEN_IDS)[number]}`;

export const PREFERENCE_KEYS = [
  PREF.lowStockDigestEnabled,
  PREF.invoiceDueDigestEnabled,
  PREF.pushEnabled,
  PREF.staffOrderEmail,
  PREF.staffBuyerChangeEmail,
  PREF.invoiceEmailCopy,
  PREF.locale,
  PREF.billLastSupplierId,
  PREF.paymentLastMethod,
  PREF.ordersPosMode,
  PREF.customersPageSize,
  PREF.invoicesPageSize,
  PREF.invoicesSort,
  PREF.productsView,
  PREF.suppliersView,
  PREF.productsPageSize,
  PREF.customerInvoicesPageSize,
  PREF.customerInvoicesSort,
  /** W-1374 P-61c: `list.<screenId>` holds that list's JSON `ListPrefV1` (checkListPrefWrite), one key per kit screen. */
  ...(LIST_SCREEN_IDS.map(listPrefKey) as ListPrefKey[]),
] as const;

export type PreferenceKey = (typeof PREFERENCE_KEYS)[number];

/** Body of PATCH /users/me/preferences: a partial map of allow-listed keys to string values. */
export type PreferencePatch = Partial<Record<PreferenceKey, string>>;
