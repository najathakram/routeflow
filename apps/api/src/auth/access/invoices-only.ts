import { UserRole, type Prisma } from "@prisma/client";
import type { StaffAccess } from "@routeflow/types";
import type { StaffCapability } from "../permissions/staff-capabilities";

/**
 * W-3531: two ready-made accesses for one employee, "Invoices only" and "Invoices and payments". Both start closed: the
 * person reaches the handlers in `OPEN_HANDLERS` and no other, so a new route is closed until someone lists it. These are
 * the values stored on the person's row (`User.deniedCapabilities`); without one nothing here applies. They limit an
 * OPERATOR only.
 */
export const INVOICES_ONLY = "ALL_EXCEPT_INVOICING";
export const INVOICES_AND_PAYMENTS = "ALL_EXCEPT_INVOICING_AND_PAYMENTS";

export type AccessLimit = Exclude<StaffAccess, "EVERYTHING">;

const isAccess = (value: string) => value.startsWith("ALL_EXCEPT_");

/**
 * The ready-made access an operator's row carries, or null (no limit; also a row read without the column). Any other
 * `ALL_EXCEPT_` value, mistyped or from a later version, or both stored: the stricter one.
 */
export function accessOf(row: {
  deniedCapabilities?: readonly string[] | null;
}): AccessLimit | null {
  const held = row.deniedCapabilities?.filter(isAccess) ?? [];
  if (!held.length) return null;
  return held.every((v) => v === INVOICES_AND_PAYMENTS) ? "INVOICES_AND_PAYMENTS" : "INVOICES_ONLY";
}

/** The column's values with the access set to `access`: never two of them, every other entry kept. */
export function withAccess(held: readonly string[], access: StaffAccess): string[] {
  const kept = held.filter((v) => !isAccess(v));
  if (access === "EVERYTHING") return kept;
  return [...kept, access === "INVOICES_ONLY" ? INVOICES_ONLY : INVOICES_AND_PAYMENTS];
}

const PRICES: StaffCapability = "EDIT_LINE_PRICE";

/** W-3599: the price switch on top of a ready-made access, stored in `User.grantedCapabilities`. */
export const hasPrices = (row: { grantedCapabilities?: readonly string[] | null }): boolean =>
  !!row.grantedCapabilities?.includes(PRICES);

/** That column's values with the switch on or off, every other entry kept. */
export const withPrices = (held: readonly string[], on: boolean): string[] => [
  ...held.filter((v) => v !== PRICES),
  ...(on ? [PRICES] : []),
];

/** An API literal (the shared package ships raw TypeScript, so a runtime import would crash `node dist/main.js`). */
export const STAFF_ACCESSES = [
  "EVERYTHING",
  "INVOICES_ONLY",
  "INVOICES_AND_PAYMENTS",
] as const satisfies readonly StaffAccess[];

/** Spread into every "all staff" query (staff-recipients.pin.spec.ts): someone with either access gets no staff notice. */
export const NOT_LIMITED_STAFF = {
  NOT: {
    role: UserRole.OPERATOR,
    deniedCapabilities: { hasSome: [INVOICES_ONLY, INVOICES_AND_PAYMENTS] },
  },
} satisfies Prisma.UserWhereInput;

/**
 * What a ready-made access may call, keyed "Controller.method" as in permission-map.pinned.ts. `payments`: open only for
 * "Invoices and payments".
 */
export const OPEN_HANDLERS: Readonly<Record<string, { payments?: true }>> = {
  // own account
  "AuthController.login": {},
  "AuthController.logout": {},
  "AuthController.refresh": {},
  "AuthController.changePassword": {},
  "AuthController.setPassword": {},
  "AuthController.listSessions": {},
  "AuthController.revokeSession": {},
  "UsersController.getMe": {},
  "UsersController.getMyPermissions": {},
  "UsersController.getMyPreferences": {},
  "UsersController.updateMyPreferences": {},
  // what every page of the web app reads
  "AppLinksController.get": {},
  "TenantsController.getBranding": {},
  "TenantsController.getMyAddons": {},
  "TenantsController.getMyFeatures": {},
  "SettingsController.getSettings": {},
  "SettingsController.getInvoiceSettings": {},
  "SettingsController.getPricingTierLabels": {},
  "TrackedCategoriesController.findAll": {},
  "PublicPlacesController.autocomplete": {},
  "PublicPlacesController.details": {},
  "PublicPlacesController.publicConfig": {},
  // invoices
  "InvoicesController.findAll": {},
  "InvoicesController.findOne": {},
  "InvoiceSoldController.sold": {}, // W-3656: names and counts
  "InvoicesController.update": {}, // his own saved draft (own-draft.ts); with the switch any invoice
  "InvoicesController.saveAddresses": {}, // the same invoices
  "InvoicesController.editPreview": {}, // with the switch only
  "InvoicesController.getPdf": {},
  "InvoicesController.send": {},
  "InvoicesController.sendEmail": {},
  "InvoiceIssueSaleController.issueSale": {},
  "OrdersController.sell": {},
  "OrdersController.finalizeSell": {},
  "OrdersController.getStockAvailability": {},
  // payments
  "InvoicesController.recordPayment": { payments: true },
  "InvoicesController.recordStandalonePayment": { payments: true }, // one invoice, paid in full and more
  "InvoicesController.uploadPaymentImage": { payments: true }, // on a payment he recorded
  "PaymentAllocationController.methods": { payments: true },
  "PaymentKeyStatusController.resolve": { payments: true },
  // products
  "ProductsController.findAll": {},
  "ProductsController.findOne": {},
  "ProductsController.findByBarcode": {},
  "ProductsController.listCategories": {},
  "ProductCategoriesController.list": {},
  "ProductCategoriesController.getLabels": {},
  "ProductUnitsController.list": {},
  "UnitsController.list": {},
  // customers; both price reads, so the customer's own price fills in on a new invoice
  "CustomersController.findAll": {},
  "CustomersController.findOne": {},
  "CustomersController.create": {},
  "CustomersController.listContacts": {},
  "CustomersController.listTags": {},
  "CustomersController.getCustomerPrices": {},
  "CustomerPriceLayerController.layer": {},
  "CustomerPriceHistoryController.getPriceSummary": {}, // W-3924: the last price only; the history itself is closed
  // own unfinished forms (DraftsService reads and writes by the signed-in user)
  "DraftsController.list": {},
  "DraftsController.create": {},
  "DraftsController.get": {},
  "DraftsController.update": {},
  "DraftsController.remove": {},
};
