import { UserRole, type Prisma } from "@prisma/client";
import type { StaffAccess } from "@routeflow/types";

/**
 * W-3531: two ready-made accesses for one employee, "Invoices only" and "Invoices and payments". Both start closed: the
 * person reaches the handlers in `OPEN_HANDLERS` and no other, so a new route is closed until someone lists it. These are
 * the values stored on the person's row (`User.deniedCapabilities`); without one nothing here applies. They limit an
 * OPERATOR only.
 */
export const INVOICES_ONLY = "ALL_EXCEPT_INVOICING";
export const INVOICES_AND_PAYMENTS = "ALL_EXCEPT_INVOICING_AND_PAYMENTS";

/** The ready-made access an operator's row carries, or null (no limit; also a row read without the column). */
export function accessOf(row: {
  deniedCapabilities?: readonly string[] | null;
}): Exclude<StaffAccess, "EVERYTHING"> | null {
  if (row.deniedCapabilities?.includes(INVOICES_ONLY)) return "INVOICES_ONLY"; // both stored: the stricter wins
  return row.deniedCapabilities?.includes(INVOICES_AND_PAYMENTS) ? "INVOICES_AND_PAYMENTS" : null;
}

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
  "BillingStatusController.get": {},
  "PublicPlacesController.autocomplete": {},
  "PublicPlacesController.details": {},
  "PublicPlacesController.publicConfig": {},
  // invoices
  "InvoicesController.findAll": {},
  "InvoicesController.findOne": {},
  "InvoicesController.getPdf": {},
  "InvoicesController.send": {},
  "InvoicesController.sendEmail": {},
  "InvoiceIssueSaleController.issueSale": {},
  "OrdersController.sell": {},
  "OrdersController.finalizeSell": {},
  "OrdersController.getStockAvailability": {},
  // payments
  "InvoicesController.recordPayment": { payments: true },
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
  // own unfinished forms (DraftsService reads and writes by the signed-in user)
  "DraftsController.list": {},
  "DraftsController.create": {},
  "DraftsController.get": {},
  "DraftsController.update": {},
  "DraftsController.remove": {},
};
