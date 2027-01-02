// ─── Enums (synced with apps/api/prisma/schema/*.prisma) ────────────────────────

export enum UserRole {
  OPERATOR = "OPERATOR",
  TENANT_ADMIN = "TENANT_ADMIN",
  CUSTOMER = "CUSTOMER",
  DRIVER = "DRIVER",
  SUPER_ADMIN = "SUPER_ADMIN",
}

export enum UserStatus {
  ACTIVE = "ACTIVE",
  INACTIVE = "INACTIVE",
  SUSPENDED = "SUSPENDED",
}

export enum OrderStatus {
  PENDING = "PENDING",
  CONFIRMED = "CONFIRMED",
  OUT_FOR_DELIVERY = "OUT_FOR_DELIVERY",
  DELIVERED = "DELIVERED",
  CANCELLED = "CANCELLED",
}

export enum ItemStatus {
  PENDING = "PENDING",
  CONFIRMED = "CONFIRMED",
  PARTIAL = "PARTIAL",
  DELIVERED = "DELIVERED",
  CANCELLED = "CANCELLED",
}

export enum RouteRunStatus {
  SCHEDULED = "SCHEDULED",
  IN_PROGRESS = "IN_PROGRESS",
  COMPLETED = "COMPLETED",
  CANCELLED = "CANCELLED",
}

export enum RouteRunStopStatus {
  PENDING = "PENDING",
  IN_PROGRESS = "IN_PROGRESS",
  COMPLETED = "COMPLETED",
  SKIPPED = "SKIPPED",
}

export enum MutationType {
  DELIVERED = "DELIVERED",
  PARTIAL = "PARTIAL",
  REFUSED = "REFUSED",
  ADD_ON = "ADD_ON",
  SUBSTITUTED = "SUBSTITUTED",
}

export enum TxnStatus {
  UNPAID = "UNPAID",
  PARTIAL = "PARTIAL",
  PAID = "PAID",
}

// #2722: the legacy `enum PaymentMethod` that lived here SHADOWED api/enums.ts' PaymentMethod
// (a local declaration beats `export *`), so importers got a TS enum that string literals don't
// satisfy. The one PaymentMethod is now PAYMENT_METHOD_VALUES' union (api/enums.ts, parity-pinned).
// SA-650: same for the legacy `enum FulfillPath { ROUTE, SHIP }` — it shadowed api/enums.ts' FulfillPath,
// whose FULFILL_PATH_VALUES union now carries PICKUP too.

export enum RouteKind {
  SCHEDULED = "SCHEDULED",
  ADHOC = "ADHOC",
}

export enum DriverStatus {
  ACTIVE = "ACTIVE",
  INACTIVE = "INACTIVE",
}

// ─── Shared Types ─────────────────────────────────────────────────────────────

export interface User {
  id: string;
  email: string;
  username: string;
  role: UserRole;
  status: UserStatus;
  createdAt: string;
  /** B461: the new login email this user is waiting to confirm (a live change request), else null. */
  pendingEmail?: string | null;
}

export interface Order {
  id: string;
  orderNumber?: string;
  status: OrderStatus;
  customerId: string;
  routeRunId?: string;
  subtotal: number;
  tax: number;
  total: number;
  urgent: boolean;
  createdAt: string;
}

export interface PaginatedResponse<T> {
  data: T[];
  meta: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
}

export interface ApiResponse<T> {
  data: T;
  message: string;
  success: boolean;
}

// ─── Pack size (Product.unitsPerBox capture) ──────────────────────────────────

export type { PackSizeConfidence, PackSizeParse, PackSizeSuggestion } from "./pack-size";
export { formatCountList, parsePackSizeDetailed, suggestPackSize } from "./pack-size";

// ─── Trip grouping (ad-hoc trip stop grouping helper) ─────────────────────────

export * from "./trip-grouping";

// ─── Sentinel emails (B910 — one impl for web/mobile; the api keeps a spec-pinned local copy) ──

export * from "./internal-email";
export * from "./stock-count-commit-copy";
export * from "./api/stock-count";
export * from "./api/stock-reset";

// ─── Post-delivery invoice prompt (#2089) ─────────────────────────────────────

export * from "./post-delivery-invoice-prompt";
export * from "./order-applied-credits";
// SA-839 §3: the filed-month note an unvoid's success toast adds (web + mobile)
export * from "./unvoid-amended-period";

// ─── Shared API DTOs + Prisma-enum parity (wave E / imp-10b) ──────────────────
//
// Request/response shapes duplicated identically (or near-identically) between
// apps/web/lib/api/* and apps/mobile/lib/api/* — moved here per the DTO sweep
// (`.claude/pipeline/wave-E-structure/2026-09-03-imp-10b-shared-dtos/sweep.md`).
// Prisma-enum mirrors live in `./api/enums.ts`, pinned set-equal to
// `@prisma/client` by `apps/api/src/common/enum-parity.spec.ts`.

export * from "./order-line-backorder";
export * from "./invoice-line-code";
export * from "./invoice-status-tone"; // W-1470: the one invoice status table (tone, staff word, buyer word, legend)
export * from "./invoice-status-two-fact"; // W-1470 PR-3: the two-fact invoice status (SA-1554), one reader for web and mobile
export * from "./piece-synonyms";
export * from "./api/enums";
export * from "./api/invoice-account"; // SA-1197: the invoice account block rows + its one label map
export * from "./api/invoice-template"; // W-1486: the one list of invoice template sections + the invoice settings DTO
export * from "./api/payment-receipt"; // SA-1208 D1: the read-only receipt view (types and one pure label helper)
export * from "./api/product-count";
export * from "./api/billing";
export * from "./api/pay-request";
export * from "./api/bill-units"; // W-2213: last billed unit per supplier
export * from "./api/payables"; // W-2005: the A/P aging report shape
export * from "./api/billing-status";
export * from "./api/tenant-bucket";
export * from "./api/platform-admin-activation";
export * from "./api/orders";
export * from "./api/payment-key";
export * from "./api/payment-ref";
export * from "./payment-ref-copy";
export * from "./payment-method-copy";
export * from "./credit-over-limit-copy";
export * from "./counter-copy";
export * from "./order-route-stop-copy";
export * from "./counter-default-tender";
export * from "./no-longer-fits-copy";
export * from "./api/purchase-orders";
export * from "./po-send-copy";
export * from "./api/customers";
export * from "./api/statement";
export * from "./api/due-alert";
export * from "./api/refund-history";
export * from "./api/credit-use";
export * from "./api/products";
export * from "./api/stock-level";
export * from "./api/product-prices-v2";
export * from "./api/finance";
export * from "./api/backorder-report";
export * from "./api/recurring-sale";
export * from "./api/credit-notes";
export * from "./api/returns";
export * from "./api/buyer-order-edit";
export * from "./api/inline-returns";
export * from "./api/regulated";
export * from "./api/routes";
export * from "./api/decimal";
export * from "./api/buyer";
export * from "./api/misc";
export * from "./api/invoices";
export * from "./api/invoice-address";
export * from "./api/update-from-order";
export * from "./api/order-edit-invoice-out-of-step";
export * from "./api/order-edit-total";
export * from "./api/crm";
export * from "./api/checks";
export * from "./api/features";
export * from "./api/fulfilment";
export * from "./api/profiles";
export * from "./api/external-payment";
export * from "./api/payment-void-impact";
export * from "./api/restrictions";
export * from "./api/restrictions-settings";
export * from "./api/product-labels";
export * from "./api/restrictions-admin";
export * from "./api/buyer-reorder";
export * from "./api/line-order";
export * from "./api/line-grouping";
export * from "./api/line-edit-mode";
export * from "./api/selling-restrictions";
export * from "./api/messaging-matrix";
export * from "./api/messaging-delivery";
export * from "./api/staff-order-email";
export * from "./api/us-states";
export * from "./api/zip-state";
export * from "./api/config-snapshots";
export * from "./api/feature-changes";
export * from "./api/auto-locks";
export * from "./api/counter-day-close";
export * from "./api/counter-drawer-event";
export * from "./api/counter-sale";
export * from "./api/saved-without-invoice";
export * from "./api/credit-words"; // SA-1211 A1.4: the one word for credit
export * from "./api/receipt";
export * from "./api/counter-quick-keys";
export * from "./api/nav-layout";
export * from "./api/interface-presets"; // W-1501: the screen setups table (menu order, pins, dashboard first)
export * from "./api/list-screens"; // SA-1300: list kit registry and stored column choice
export * from "./api/list-columns"; // W-2855: the business's column choice per list
export * from "./api/list-kit-rollout"; // W-1374 P-61d: the business list kit rollout map and its one parser
export * from "./api/list-page-size"; // IF-9b: rows per page (person, then business default, then 20)
export * from "./api/invoice-start-mode"; // IF-1b: how a new invoice starts (chooser, sale or invoices_only)
export * from "./api/invoice-cc"; // IF-8b: the business CC list on invoice emails
export * from "./api/import";
export * from "./api/analytics-insights";
export * from "./api/fulfilment-methods";
export * from "./api/price-history";
export * from "./api/order-suggestions";
export * from "./api/order-cancel";
export * from "./api/ship-state";
export * from "./api/estimate-moves"; // SA-1263: the one estimate allowed-moves table
export * from "./shipment-save";
export * from "./api/order-tracking";
export * from "./api/onboarding";
export * from "./api/order-tracking-view";
export * from "./api/error-codes";
export * from "./api/cost-unit"; // W-2207: UnitRef + the per / expectedFactor / unitConfirmed fields of a cost write
export * from "./api/invoice-customer-move"; // W-1850: move a draft invoice to another customer
export * from "./api/moved-prices";
export * from "./api/audit-events";
export * from "./api/app-links";
export * from "./api/ai-allowance";
export * from "./api/policies";
export * from "./api/inventory-settings";
export * from "./api/preferences";
export * from "./api/settings-registry";
export * from "./api/rf-invoices";
export * from "./api/tenant-zone";
export * from "./api/permissions";
export * from "./api/staff-capabilities";
export * from "./api/payment-preview";
export * from "./payment-terms";
export * from "./api/surface-access";
export * from "./api/dashboard-layout";
export * from "./api/dashboard-tiles";
export * from "./api/ops-dashboard";
export * from "./api/surface-layout";
export * from "./api/surface-layout-chain";

// ─── Developer mode (hidden dispatch/driver/route addon) ──────────────────────

/**
 * Legacy TenantAddon.addonKey for the hidden platform-admin "developer mode" flag.
 * Owner decision 2026-08-28: `developer_mode` unlocks ONLY genuinely in-development
 * surfaces — today that's the mobile `(driver)` app section, the mobile role-picker
 * driver option, and the mobile `(tenant)` dispatch tab. It no longer unlocks the two
 * GA delivery addons (`recurring_routes` / `order_delivery`) anywhere in client UI —
 * client gates read the feature addon alone via `useRoutesAccess`/`useDeliveryAccess`.
 * The dispatch API still accepts it as an any-of key on `@RequireAddon` purely so a
 * dev tenant can exercise those in-dev surfaces end-to-end.
 * Bridge-to-catalog (later): LEGACY_ADDON_KEY_TO_SKU -> DEV_MODE sku granting flag.dispatch_live.
 */
export const DEVELOPER_MODE_ADDON = "developer_mode";

/**
 * TenantAddon.addonKey gating at-door payment collection by drivers (owner
 * decision 2026-08-24: OPT-IN per tenant — acme collects at the door,
 * acme-distribution bills on account only). Server-enforced: complete-with-payment
 * 403s without it; the plain complete endpoint (deliveries + POD +
 * auto-invoice, no money) is always available.
 */
export const DRIVER_PAYMENTS_ADDON = "driver_payments";

/**
 * Per-tenant feature addons for the two delivery products (owner decision
 * 2026-08-25): tenants may run standing routes, ad-hoc order delivery, or both.
 * Owner decision 2026-08-28: `developer_mode` no longer unlocks either of these —
 * client gates read the feature addon alone (`useRoutesAccess`/`useDeliveryAccess`).
 * Server-side, the dispatch API accepts `developer_mode` as an any-of alongside
 * these keys so dev tenants can still exercise in-dev surfaces end-to-end.
 */
export const RECURRING_ROUTES_ADDON = "recurring_routes";
export const ORDER_DELIVERY_ADDON = "order_delivery";

/**
 * TenantAddon.addonKey gating the AI document-reading features (owner decision
 * 2026-08-28): vendor-bill scan, batch invoice scan, supplier-statement scan,
 * and expense-receipt extraction. Gated via @RequireAddon("ocr") on those
 * endpoints; the gate's rollout state lives in
 * apps/api/src/billing/addon-gate-registry.ts and currently ships `dark`
 * (allow + would-deny warn, no 403) — it flips to `enforced` only after the
 * owner runs apps/api/scripts/report-addon-gate-blast-radius.mjs. Granted from
 * the platform-admin tenant page or via the OCR_PACK_250 SKU bridge.
 * ⚠️ Web/mobile entry surfaces are NOT yet hidden behind
 * `useHasAddon(OCR_ADDON)` — follow-up owed; until then, tenants without the
 * addon still see scan buttons (and will get 403s once the key is enforced).
 * Route insights are NOT covered by this key.
 */
export const OCR_ADDON = "ocr";
export * from "./api/dunning-clock";

// ─── Licence validity (B330: the ONE "is this licence still good" rule) ───────

export {
  displayLicenceStatus,
  isLicenceExpired,
  isLicenceLive,
  licenceExpiryCutoff,
} from "./licence-validity";
export * from "./api/ready-for-pickup";
export * from "./api/stock-availability";
export * from "./api/stock-position";
export * from "./stop-completion-key";
export * from "./api/discount-tax-base";
export * from "./api/invoice-text-field"; // B1579: a cleared prefilled note or terms sends ""
export * from "./api/product-name";
export * from "./api/family-join";
export * from "./api/family-rename";
export * from "./api/bulk-category";

// SA-1551 (row 38): the one receivables reader shared contract (kinds, aging buckets, row and summary DTOs).
export * from "./api/receivables";
