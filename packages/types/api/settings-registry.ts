import { PREF } from "./preferences";

/**
 * Settings registry (WS5 / SA-602): every configurable setting, in ALL THREE homes, with the
 * screen that edits it. `validateSettingsRegistry` is the single rule set; the api spec
 * (every SystemConfig key a settings controller writes is registered) and the web spec (every
 * screen resolves to something the operator can open) both run it.
 *
 * Homes (SA-602, split by KIND):
 *  - `policy`       tenant BEHAVIOUR switches (policy store, #1337);
 *  - `systemConfig` tenant CONFIG DATA (SystemConfig); no new behaviour key may live here;
 *  - `userPref`     per-USER preferences (`users/me/preferences`);
 *  - `tenantConfig` tenant CONFIG DATA stored as columns on `TenantConfig` (e.g. `timezone`,
 *    SA-738); the key is the column name;
 *  - `featureConfig` tenant BEHAVIOUR modes stored as `TenantFeatureConfig` rows (the feature
 *    registry's config blocks, e.g. `fulfilment_model`); the key IS the feature key.
 */
export type SettingHome = "policy" | "systemConfig" | "userPref" | "featureConfig" | "tenantConfig";
export type SettingKind = "config" | "behaviour" | "preference" | "memo";
export type SettingStatus =
  | "live"
  | "legacy"
  | "pending #1337"
  | "pending WS4"
  // Units program S6: registered dark, no reader or writer until the settings slice (S18) ships.
  | "pending units S18"
  // W-1374 P-61c: the list kit's server column store; no screen reads it until its first screen ships.
  | "pending W-1374"
  // W-1962 W1a (F9): the policy store, its reader and PUT /policies/:key are live; only the customer's screen is not built.
  | "pending screen";

/**
 * W-1962 Q1: who can change a setting. "tenant" = the customer, and us (we can always change anything through
 * the back office, so there is no "both"); "platform" = only we change it. The API keeps pinned copies
 * (`PolicyEntry.editableBy`, `FeatureDef.config.editableBy`, `PLATFORM_ONLY_SETTING_KEYS`).
 */
export type SettingEditableBy = "tenant" | "platform";
/** A risky "tenant" setting may carry an acknowledgement the server checks (a confirm drawn only on the page is advice, L-400). */
export type SettingConfirm = "tick" | "typed";

export interface SettingRow {
  /** Exact key, or a prefix pattern ending in `*` (e.g. `margin.floor.category.*`). */
  key: string;
  home: SettingHome;
  kind: SettingKind;
  status: SettingStatus;
  /** A hub href (`/settings?tab=…`, `/settings/…`), an in-hub anchor (`#…`), or an off-hub screen. */
  screen?: string;
  /** Required instead of `screen` for rows whose surface is not built yet. */
  plannedSurface?: string;
  adminOnly?: boolean;
  /** Who can change it (W-1962 Q1). Required: a row without it fails the build. */
  editableBy: SettingEditableBy;
  confirm?: SettingConfirm;
}

/**
 * SystemConfig BEHAVIOUR keys grandfathered from before SA-602. FROZEN: a spec pins the exact key
 * set, so "no new ones may join" is enforced, not a comment. Each carries why it is grandfathered
 * and where it moves (the policy registry, #1337, R1.3 keys).
 */
export const LEGACY_SYSTEM_CONFIG_BEHAVIOUR: Record<string, { reason: string; target: string }> = {
  "selling_restrictions.enabled": {
    reason:
      "Master on/off for selling restrictions; shipped as a SystemConfig switch before SA-602.",
    target: "policy key (R1.3) once #1337 lands; moved per key with a backfill, never in bulk",
  },
  "selling_restrictions.governing_address": {
    reason: "Billing-first vs shipping-first changes enforcement outcomes; written with .enabled.",
    target: "policy key (R1.3) moving together with selling_restrictions.enabled",
  },
  "invoice.depositCollectAtOrder": {
    reason: "Boolean tenant policy switch in SystemConfig since #465 (2026-08-27), before SA-602.",
    target: "policy key (R1.3) under the invoicing area",
  },
};

export const LEGACY_SYSTEM_CONFIG_BEHAVIOUR_KEYS = Object.keys(LEGACY_SYSTEM_CONFIG_BEHAVIOUR);

/** Screens that live outside the settings hub link list, each with why it is still a screen. */
export const OFF_HUB_SCREENS: Record<string, string> = {
  "/settings": "Pricing tier names and Packing slips cards, rendered on the hub page itself",
  "/compliance/[categoryId]": "Tobacco analytics toggle in the compliance pack panel",
  "app:language-switcher": "Web language switcher (locale)",
  "mobile:settings": "Mobile operator settings (push notifications)",
  implicit: "Remembered last-used default; not a setting anyone edits",
  "/settings?tab=fulfilment#delivery-method":
    "Fulfillment tab, Delivery method card: listed in the admin hub / rail (Fulfillment row) and reached by its ?tab= link, only when self-serve is on",
  "/settings?tab=fulfilment#counter-sales":
    "Fulfillment tab, Counter sales card: listed in the admin hub / rail (Counter sales row) and reached by its ?tab= link, only when self-serve is on",
  "/orders/counter-sale":
    "Counter sale screen: the Quick keys grid's Edit keys dialog saves the pins and hides here; opened from the till, not the settings hub",
  "/orders":
    "Create Order header: the POS mode switch saves orders.posMode here; opened from the orders list, not the settings hub",
  "/customers": "Customers list pager: Rows per page saves the person's own page size (IF-9b)",
  "/invoices": "Invoices list pager: Rows per page saves the person's own page size (IF-9b)",
  "/products": "Products list pager: Rows per page saves the person's own page size (IF-9b)",
  "/suppliers": "Suppliers page: the List/Grid toggle saves the person's own view (W-2344)",
  "/credit-notes":
    "Credit memos list: the Columns button saves what the list shows for the whole business (W-2863)",
  "/purchase-orders":
    "Purchase orders list: the Columns button saves what the list shows for the whole business (W-3913)",
  "/returns":
    "Returns list: the Columns button saves what the list shows for the whole business (W-3913)",
  "/finance/payments":
    "Payments received list: the Columns button saves what the list shows for the whole business (W-3913)",
  "/vendor-bills":
    "Bills list: the Columns button saves what the list shows for the whole business (W-2855)",
  "/customers/[id]":
    "Customer page, Invoices tab pager: Rows per page saves the person's own page size (IF-9b)",
};

const cfg = (key: string, screen: string, extra: Partial<SettingRow> = {}): SettingRow => ({
  key,
  home: "systemConfig",
  editableBy: "tenant",
  kind: "config",
  status: "live",
  screen,
  ...extra,
});

export const SETTINGS_REGISTRY: SettingRow[] = [
  // ── systemConfig: settings controller writers ────────────────────────────────
  cfg("settings.taxRate", "/settings?tab=profile"),
  cfg("settings.logoUrl", "/settings?tab=profile"),
  // Counter sale quick keys (SA-747): pins, hides, window and cap as one JSON value; edited from the counter screen.
  cfg("settings.quickKeys", "/orders/counter-sale"),
  // Per-tenant sidebar layout (SA-1209): pinned, order, hidden as one JSON value; written only by PATCH /settings/nav-layout,
  // from Settings > Sidebar (W-1499 S2).
  cfg("settings.navLayout", "/settings?tab=sidebar", { adminOnly: true }),
  cfg("settings.receiptFooter", "/settings?tab=profile"),
  // W-2855: the columns the business hides on a list; a tenant admin ticks them on the list itself.
  cfg("settings.listColumns.vendorBills", "/vendor-bills", { adminOnly: true }),
  cfg("settings.listColumns.orders", "/orders", { adminOnly: true }),
  cfg("settings.listColumns.invoices", "/invoices", { adminOnly: true }),
  cfg("settings.listColumns.customers", "/customers", { adminOnly: true }),
  cfg("settings.listColumns.products", "/products", { adminOnly: true }),
  cfg("settings.listColumns.suppliers", "/suppliers", { adminOnly: true }),
  cfg("settings.listColumns.creditNotes", "/credit-notes", { adminOnly: true }),
  cfg("settings.listColumns.purchaseOrders", "/purchase-orders", { adminOnly: true }),
  cfg("settings.listColumns.returns", "/returns", { adminOnly: true }),
  cfg("settings.listColumns.payments", "/finance/payments", { adminOnly: true }),
  // IF-9b: the business's default rows per page on lists (a person's own pick wins).
  cfg("lists.defaultPageSize", "/settings?tab=profile"),
  // IF-1b: what New invoice opens on (chooser, sale or invoices_only); a tenant admin sets it on Settings > Invoicing.
  cfg("invoices.startMode", "/settings?tab=invoicing", { adminOnly: true }),
  // IF-8b: who is copied on the invoice email (0-3 addresses) and whether automatic sends copy them; a tenant admin sets both on Settings > Invoicing.
  cfg("invoice.ccRecipients", "/settings?tab=invoicing", { adminOnly: true }),
  cfg("invoice.ccAutomaticSends", "/settings?tab=invoicing", { adminOnly: true }),
  ...[
    "fromName",
    "fromEmail",
    "smtpHost",
    "smtpPort",
    "smtpUser",
    "smtpPassword",
    "smtpSecure",
  ].map((k) => cfg(`email.${k}`, "/settings?tab=email", { adminOnly: true })),
  // Perms PR1: every email (SMTP) and Claude AI settings endpoint is TENANT_ADMIN-only
  cfg("email.sendingDomain", "/settings?tab=email", { adminOnly: true }),
  cfg("anthropic.apiKey", "/settings?tab=integrations", { adminOnly: true }),
  ...[
    "serviceTimeMinutes",
    "defaultStartTime",
    "averageSpeedKmh",
    "defaultDepotLat",
    "defaultDepotLng",
  ].map((k) => cfg(`route.${k}`, "#route-defaults")),
  cfg("invoice.defaultTerms", "/settings?tab=invoicing"),
  cfg("invoice.hideOriginalPrice", "/settings?tab=invoicing"),
  cfg("invoice.hideBarcodes", "/settings?tab=invoicing"),
  cfg("invoice.hidePerPiece", "/settings?tab=invoicing"),
  cfg("invoice.hideSectionSubtotals", "/settings?tab=invoicing"),
  cfg("invoice.showCategorySummary", "/settings?tab=invoicing"), // W-1367 PR-3
  cfg("invoice.showCategorySections", "/settings?tab=invoicing"), // W-1485 PR-4: the seed switch, frozen on each new invoice
  cfg("invoice.hideAmountPaid", "/settings?tab=invoicing"),
  cfg("invoice.hideBalanceDue", "/settings?tab=invoicing"),
  cfg("invoice.showAccountBalance", "/settings?tab=invoicing"), // SA-1197
  cfg("invoice.accountBalanceMode", "/settings?tab=invoicing"), // IF-4b
  cfg("invoice.accountBalancePlace", "/settings?tab=invoicing"), // W-3739
  cfg("invoice.hideDueTerms", "/settings?tab=invoicing"), // W-1486
  cfg("invoice.showPaymentInstructions", "/settings?tab=invoicing"),
  cfg("invoice.footerText", "/settings?tab=invoicing"),
  cfg("invoice.productTotalsPlaces", "/settings?tab=invoicing"), // W-2719
  cfg("invoice.productLines", "/settings?tab=invoicing"),
  cfg("invoice.depositDefaultPercent", "/settings?tab=invoicing"),
  {
    key: "invoice.depositCollectAtOrder",
    home: "systemConfig",
    editableBy: "tenant",
    kind: "behaviour",
    status: "legacy",
    screen: "/settings?tab=invoicing",
  },
  cfg("costing.method", "/settings?tab=costing"),
  cfg("margin.floor.default", "/settings?tab=costing"),
  cfg("margin.floor.category.*", "/settings?tab=costing"),
  cfg("remittance.config", "/settings?tab=remittance"),
  cfg("pricing.tierLabels", "/settings"),
  // Units program S6 (PLAN §1.2, SA-795 (h)): dark CONFIG rows; nothing reads or writes them yet. Their defaults
  // (0% tier rules, order unit "pack", invoice unit "legacy" = today) live in @routeflow/pricing: the keys and
  // unit defaults in units-prices-v2.ts, the tier rules' DEFAULT_TIER_RULES in the units core (price-ladder.ts).
  ...(
    [
      [
        "pricing.tierRules",
        "Settings > Pricing: tier rules (% below Retail) with an impact preview (units S18)",
      ],
      [
        "units.orderUnit",
        "Settings > Units: the business order unit, new products only (units S18)",
      ],
      ["units.invoiceUnit", "Settings > Units: the business invoice unit (units S18, S23)"],
    ] as const
  ).map(([key, plannedSurface]): SettingRow => ({
    key,
    home: "systemConfig",
    editableBy: "platform", // no customer route writes it (units program S18 adds the screen)
    kind: "config",
    status: "pending units S18",
    plannedSurface,
  })),
  // Receipt email limits (SA-751r change 4): read with their defaults (3 per order, 100 per tenant per day); no editor yet.
  ...[
    "receipts.email.perOrder",
    "receipts.email.perTenantPerDay",
    "receipts.email.perAddressPerDay",
  ].map((key): SettingRow => ({
    key,
    home: "systemConfig",
    editableBy: "platform", // no editor yet: the defaults apply
    kind: "config",
    status: "pending WS4",
    plannedSurface: "Receipt email limits (no editor yet; the defaults apply until one ships)",
  })),
  // ── systemConfig: other writers ──────────────────────────────────────────────
  cfg("tobacco.excludeFromMainAnalytics", "/compliance/[categoryId]", { adminOnly: true }),
  {
    key: "selling_restrictions.enabled",
    home: "systemConfig",
    editableBy: "tenant",
    kind: "behaviour",
    status: "legacy",
    screen: "/settings/restrictions",
    adminOnly: true,
  },
  {
    key: "selling_restrictions.governing_address",
    home: "systemConfig",
    editableBy: "tenant",
    kind: "behaviour",
    status: "legacy",
    screen: "/settings/restrictions",
    adminOnly: true,
  },
  // WS4 (SA-606) staff order email "Also send to" list: tenant CONFIG DATA (a JSON array of
  // addresses, written by `StaffEmailSettingsService` via `PUT /messaging/staff-email-settings`).
  // The switch that decides whether anything is sent is the policy row below, not this key.
  {
    key: "notifications.staffCc",
    home: "systemConfig",
    editableBy: "tenant",
    kind: "config",
    status: "pending WS4",
    plannedSurface: "WS4 staff order email 'Also send to' list (Settings → Notifications tab)",
    adminOnly: true,
  },
  // ── policy ───────────────────────────────────────────────────────────────────
  // W-1963: how a business's credit limit is applied (off | watch | block). Ours to set (platform) until the customer's own card.
  {
    key: "credit.limitMode",
    home: "policy",
    editableBy: "platform",
    kind: "behaviour",
    status: "pending screen",
    plannedSurface: "W-1963 C7: the Credit limits card (tenant admins), after the owner's go",
    adminOnly: true,
  },
  // W-1474 R3: the payment-method list and default (owner boxes 1 and 2). In the policy store and read by
  // GET /invoices/payments/methods; the Settings > Invoicing control and the form picker come with R4w (F9: not pending #1337).
  ...(["invoicing.paymentMethods", "invoicing.defaultPaymentMethod"] as const).map(
    (key): SettingRow => ({
      key,
      home: "policy",
      editableBy: "tenant",
      kind: "behaviour",
      status: "pending screen",
      plannedSurface: "W-1474 R4w: Settings > Invoicing and the staff payment form picker",
    }),
  ),
  // SA-1063: the office order-email switch (Settings → Notifications), `PUT /messaging/staff-email-settings`.
  // A TENANT_ADMIN turns it on or off; the platform env STAFF_ORDER_EMAIL stays the ceiling.
  {
    key: "notifications.staffOrderEmail",
    home: "policy",
    editableBy: "tenant",
    kind: "behaviour",
    status: "live",
    screen: "/settings?tab=notifications",
    adminOnly: true,
  },
  // WS8: the out-of-stock ordering switch (Settings -> Orders & stock), `PATCH /settings/inventory`.
  // Operators open the card read-only; only a TENANT_ADMIN changes it, so the row is not adminOnly.
  {
    key: "orders.buyerOversell",
    home: "policy",
    editableBy: "tenant",
    kind: "behaviour",
    status: "live",
    screen: "#out-of-stock-ordering",
  },
  // W-1962 W1a: the other policy keys. Each is in the policy store with a reader (or declared, no reader yet) and can be
  // written by a tenant admin through PUT /policies/:key; the two with a customer card are live, the rest wait for a screen.
  ...(
    [
      ["orders.driverAtDoorEdit", "Declared in the policy store, no reader or screen yet (pilot)"],
      ["credit.approvalThreshold", "Declared in the policy store, no reader or screen yet (pilot)"],
      [
        "invoicing.priceDisclosure",
        "Declared in the policy store, no reader or screen yet (pilot)",
      ],
      [
        "invoicing.issuedEditBy",
        "Settings > Invoicing: who edits an issued invoice (no screen yet)",
      ],
      [
        "invoicing.followUpDailyBatch",
        "Settings > Invoicing: the daily Follow up batch size (no screen yet)",
      ],
    ] as const
  ).map(([key, plannedSurface]): SettingRow => ({
    key,
    home: "policy",
    editableBy: "tenant",
    kind: "behaviour",
    status: "pending screen",
    plannedSurface,
    adminOnly: true,
  })),
  // W-3689: how pages with cost figures start (Settings > Costing > Costs on screen).
  {
    key: "pricing.costDisplay",
    home: "policy",
    editableBy: "tenant",
    kind: "behaviour",
    status: "live",
    screen: "/settings?tab=costing",
  },
  // The out-of-stock card also holds the backorder-visibility switch; the packing slip card holds its scope and its notes.
  ...(
    [
      ["orders.buyerBackorderVisibility", "#out-of-stock-ordering"],
      ["orders.packingSlipAllPaths", "/settings"],
      ["orders.packingSlipNotes", "/settings"],
      ["invoicing.statementGrouping", "/settings#statement-grouping"],
      ["invoicing.dueAlertOffsets", "/settings#due-digest"],
    ] as const
  ).map(([key, screen]): SettingRow => ({
    key,
    home: "policy",
    editableBy: "tenant",
    kind: "behaviour",
    status: "live",
    screen,
  })),
  // ── featureConfig: tenant-admin Fulfillment tab (`/settings/fulfilment`), dark behind
  // FULFILMENT_SELF_SERVE. The key is the feature-registry key; both rows are admin-only (an
  // operator reads the tab but cannot change it).
  ...(["fulfilment_model", "counter_sales"] as const).map((key): SettingRow => ({
    key,
    home: "featureConfig",
    editableBy: "tenant",
    kind: "behaviour",
    status: "live",
    screen:
      key === "fulfilment_model"
        ? "/settings?tab=fulfilment#delivery-method"
        : "/settings?tab=fulfilment#counter-sales",
    adminOnly: true,
  })),
  // W-1962 W1a: the other seven mode features (W-1954 A3 adds the two client switches). Only we change them (the back office Setup panel); no customer route
  // writes them. Their screens are the Setup panel, not the customer hub, so they carry a plannedSurface.
  ...(
    [
      ["orders_inline_returns", "Back office Setup: how returns work"],
      ["catalog_varieties", "Back office Setup: product varieties"],
      ["mixed_packs", "Back office Setup: mixed packs"],
      ["invoice_edit_moves_stock", "Back office Setup: invoice edits move stock"],
      ["invoice_edit_before_delivery", "Back office Setup: invoice edits move stock"],
      ["routes_dispatch", "Back office Setup: how routes run"],
      ["promotions", "Back office Setup: promotions"],
      ["import_opening_balances", "Back office Setup: opening balances import"],
      ["invoice_change_customer", "Back office Setup: client switches"],
      ["sale_active_customers_only", "Back office Setup: client switches"],
    ] as const
  ).map(([key, plannedSurface]): SettingRow => ({
    key,
    home: "featureConfig",
    editableBy: "platform",
    kind: "behaviour",
    status: "pending screen",
    plannedSurface,
    adminOnly: true,
  })),
  // W1: the first-question marker (`pending` / `answered` / `closed`), written by sign-up and by the first question;
  // the dashboard card reads it. A memo, not a setting anyone edits.
  {
    key: "signup.firstRun",
    home: "systemConfig",
    editableBy: "tenant",
    kind: "memo",
    status: "live",
    screen: "implicit",
  },
  // -- tenantConfig (SA-738): the business time zone, a `TenantConfig.timezone` column written by
  // `PATCH /settings` (and by signup / create-tenant). Only a TENANT_ADMIN changes it.
  {
    key: "timezone",
    home: "tenantConfig",
    editableBy: "tenant",
    kind: "config",
    status: "live",
    screen: "/settings?tab=profile",
    adminOnly: true,
  },
  // B1660 PR-3d (R-1616): "Automatically apply credits", a `TenantConfig.creditAutoApplyOnSend` column written by
  // `PATCH /settings/invoice` (a Finance permission, so not admin-only) from Settings > Invoicing.
  {
    key: "creditAutoApplyOnSend",
    home: "tenantConfig",
    editableBy: "tenant",
    kind: "config",
    status: "live",
    screen: "/settings?tab=invoicing",
  },
  // ── userPref: derived from PREF so the list cannot drift ─────────────────────
  {
    key: PREF.lowStockDigestEnabled,
    home: "userPref",
    editableBy: "tenant",
    kind: "preference",
    status: "live",
    screen: "/settings?tab=notifications",
    adminOnly: true,
  },
  {
    key: PREF.invoiceDueDigestEnabled,
    home: "userPref",
    editableBy: "tenant",
    kind: "preference",
    status: "live",
    screen: "/settings?tab=notifications",
    adminOnly: true,
  },
  {
    key: PREF.staffOrderEmail,
    home: "userPref",
    editableBy: "tenant",
    kind: "preference",
    status: "live",
    screen: "/settings?tab=notifications",
    adminOnly: true,
  },
  {
    key: PREF.staffBuyerChangeEmail,
    home: "userPref",
    editableBy: "tenant",
    kind: "preference",
    status: "live",
    screen: "/settings?tab=notifications",
    adminOnly: true,
  },
  {
    key: PREF.invoiceEmailCopy,
    home: "userPref",
    editableBy: "tenant",
    kind: "preference",
    status: "live",
    screen: "/settings?tab=notifications",
  },
  {
    key: PREF.pushEnabled,
    home: "userPref",
    editableBy: "tenant",
    kind: "preference",
    status: "live",
    screen: "mobile:settings",
  },
  {
    key: PREF.locale,
    home: "userPref",
    editableBy: "tenant",
    kind: "preference",
    status: "live",
    screen: "app:language-switcher",
  },
  {
    key: PREF.billLastSupplierId,
    home: "userPref",
    editableBy: "tenant",
    kind: "memo",
    status: "live",
    screen: "implicit",
  },
  {
    key: PREF.paymentLastMethod,
    home: "userPref",
    editableBy: "tenant",
    kind: "memo",
    status: "live",
    screen: "implicit",
  },
  {
    key: PREF.ordersPosMode,
    home: "userPref",
    editableBy: "tenant",
    kind: "preference",
    status: "live",
    screen: "/orders",
  },
  // IF-9b: rows per page, saved by the list's own pager.
  {
    key: PREF.customersPageSize,
    home: "userPref",
    editableBy: "tenant",
    kind: "preference",
    status: "live",
    screen: "/customers",
  },
  {
    key: PREF.invoicesPageSize,
    home: "userPref",
    editableBy: "tenant",
    kind: "preference",
    status: "live",
    screen: "/invoices",
  },
  {
    key: PREF.invoicesSort,
    home: "userPref",
    editableBy: "tenant",
    kind: "preference",
    status: "live",
    screen: "/invoices",
  },
  {
    key: PREF.customerInvoicesSort,
    home: "userPref",
    editableBy: "tenant",
    kind: "preference",
    status: "live",
    screen: "/customers",
  },
  {
    key: PREF.productsView,
    home: "userPref",
    editableBy: "tenant",
    kind: "preference",
    status: "live",
    screen: "/products",
  },
  {
    key: PREF.suppliersView,
    home: "userPref",
    editableBy: "tenant",
    kind: "preference",
    status: "live",
    screen: "/suppliers",
  },
  {
    key: PREF.productsPageSize,
    home: "userPref",
    editableBy: "tenant",
    kind: "preference",
    status: "live",
    screen: "/products",
  },
  {
    key: PREF.customerInvoicesPageSize,
    home: "userPref",
    editableBy: "tenant",
    kind: "preference",
    status: "live",
    screen: "/customers/[id]",
  },
  // W-1374 P-61c: the list kit's hidden columns, one JSON ListPrefV1 per kit screen.
  {
    key: "list.creditNotes",
    home: "userPref",
    editableBy: "tenant",
    kind: "preference",
    status: "pending W-1374",
    plannedSurface: "List kit column picker",
  },
  {
    key: "list.invoices",
    home: "userPref",
    editableBy: "tenant",
    kind: "preference",
    status: "pending W-1374",
    plannedSurface: "List kit column picker",
  },
  {
    key: "list.customers",
    home: "userPref",
    editableBy: "tenant",
    kind: "preference",
    status: "pending W-1374",
    plannedSurface: "List kit column picker",
  },
];

/** True when `key` is covered by an exact row or a `prefix*` pattern row. */
export function isRegisteredSettingKey(
  key: string,
  rows: readonly SettingRow[] = SETTINGS_REGISTRY,
): boolean {
  return rows.some((r) =>
    r.key.endsWith("*") ? key.startsWith(r.key.slice(0, -1)) : r.key === key,
  );
}

/** Every rule the registry must satisfy; an empty array means valid. */
export function validateSettingsRegistry(
  rows: readonly SettingRow[] = SETTINGS_REGISTRY,
  /**
   * The feature-registry keys that carry a `config` block (the api owns that registry; this package
   * cannot import it). When given, every `featureConfig` row must name one of them.
   */
  featureConfigKeys?: readonly string[],
): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    if (seen.has(r.key)) problems.push(`${r.key}: duplicate key`);
    seen.add(r.key);
    const hasSurface = !!r.screen || !!r.plannedSurface;
    if (!hasSurface) problems.push(`${r.key}: no screen and no plannedSurface`);
    if (r.screen && r.plannedSurface) problems.push(`${r.key}: has both screen and plannedSurface`);
    const pending = r.status !== "live" && r.status !== "legacy";
    if (pending && r.screen) problems.push(`${r.key}: pending rows cannot claim a screen`);
    if (r.plannedSurface && r.status === "live")
      problems.push(`${r.key}: live rows need a screen, not a plannedSurface`);
    if (
      r.home === "policy" &&
      r.status !== "pending #1337" &&
      r.status !== "pending screen" &&
      r.status !== "live"
    )
      problems.push(`${r.key}: policy rows are "pending #1337", "pending screen" or "live"`);
    if (r.home === "policy" && r.kind !== "behaviour")
      problems.push(`${r.key}: the policy store holds behaviour switches only`);
    if (r.home === "featureConfig") {
      if (r.kind !== "behaviour")
        problems.push(`${r.key}: feature-config rows are behaviour modes only`);
      if (featureConfigKeys && !featureConfigKeys.includes(r.key))
        problems.push(`${r.key}: not a feature-registry key with a config block`);
    }
    if (r.home === "tenantConfig" && r.kind !== "config")
      problems.push(`${r.key}: tenant-config rows are config data only`);
    if (r.home === "userPref" && r.kind !== "preference" && r.kind !== "memo")
      problems.push(`${r.key}: per-user home holds preferences only`);
    if (r.home === "systemConfig" && r.kind === "behaviour") {
      const legacy = r.key in LEGACY_SYSTEM_CONFIG_BEHAVIOUR;
      if (!legacy)
        problems.push(
          `${r.key}: new SystemConfig behaviour key — behaviour switches belong in the policy store (SA-602)`,
        );
      if (legacy && r.status !== "legacy")
        problems.push(`${r.key}: grandfathered key must carry status "legacy"`);
    }
  }
  return problems;
}
