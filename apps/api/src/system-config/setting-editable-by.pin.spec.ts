/**
 * W-1962 W1a, marker == guard: nothing changes for any customer on merge. Every key a customer route
 * writes is "tenant" today; every row marked "platform" is a key no customer route writes. The platform
 * list is frozen here, so moving a row is a visible one-line diff in this spec (the FLIP slice's job).
 */
import { PREFERENCE_KEYS, SETTINGS_REGISTRY } from "@routeflow/types";
import { TOBACCO_EXCLUDE_KEY } from "../analytics/analytics.service";
import { driveSettingsWriters } from "../testing/drive-settings-writers";
import { POLICY_REGISTRY } from "../policy/policy-registry";
import {
  SYSTEM_CONFIG_ENABLED,
  SYSTEM_CONFIG_GOVERNING_ADDRESS,
} from "../selling-restrictions/selling-restrictions.service";
import { INVOICE_CC_AUTOMATIC_CONFIG_KEY, INVOICE_CC_RECIPIENTS_CONFIG_KEY } from "./invoice-cc";
import { INVOICE_START_MODE_CONFIG_KEY } from "./invoice-start-mode";
import { NAV_LAYOUT_CONFIG_KEY } from "./nav-layout-settings";
import { QUICK_KEYS_CONFIG_KEY } from "./quick-keys-settings";

const rowFor = (key: string) =>
  SETTINGS_REGISTRY.find((r) =>
    r.key.endsWith("*") ? key.startsWith(r.key.slice(0, -1)) : r.key === key,
  );
const notTenant = (keys: Iterable<string>) =>
  [...keys].filter((k) => rowFor(k)?.editableBy !== "tenant");

/** The 10 mode features no customer route writes (the customer route writes fulfilment_model and counter_sales only). */
const PLATFORM_MODE_FEATURES = [
  "catalog_varieties",
  "import_opening_balances",
  "invoice_change_customer",
  "sale_active_customers_only",
  "invoice_edit_moves_stock",
  "invoice_edit_before_delivery",
  "mixed_packs",
  "orders_inline_returns",
  "promotions",
  "routes_dispatch",
];

/** Every other row no customer route writes: the credit limit mode (W-1963), the units keys, the receipt limits. */
const PLATFORM_OTHER = [
  "credit.limitMode",
  "pricing.tierRules",
  "receipts.email.perAddressPerDay",
  "receipts.email.perOrder",
  "receipts.email.perTenantPerDay",
  "units.invoiceUnit",
  "units.orderUnit",
];

describe("no row changes hands on merge", () => {
  it("every key the settings controller writes from a customer route is tenant", async () => {
    const written = await driveSettingsWriters();
    expect(written.size).toBeGreaterThan(20);
    expect(notTenant(written)).toEqual([]);
  });

  it("every key the other customer writers write is tenant", () => {
    expect(
      notTenant([
        TOBACCO_EXCLUDE_KEY,
        SYSTEM_CONFIG_ENABLED,
        SYSTEM_CONFIG_GOVERNING_ADDRESS,
        NAV_LAYOUT_CONFIG_KEY,
        QUICK_KEYS_CONFIG_KEY,
        INVOICE_CC_RECIPIENTS_CONFIG_KEY,
        INVOICE_CC_AUTOMATIC_CONFIG_KEY,
        INVOICE_START_MODE_CONFIG_KEY,
        "notifications.staffCc",
        "signup.firstRun",
        "timezone",
        "creditAutoApplyOnSend",
        "fulfilment_model",
        "counter_sales",
      ]),
    ).toEqual([]);
  });

  it("PUT /policies/:key takes every registry key; the one marked platform is credit.limitMode (W-1963), which W1b refuses to a customer", () => {
    expect(POLICY_REGISTRY.length).toBe(15);
    expect(notTenant(POLICY_REGISTRY.map((e) => e.key))).toEqual(["credit.limitMode"]);
  });

  it("every per-person preference is tenant", () => {
    expect(notTenant(PREFERENCE_KEYS)).toEqual([]);
  });

  it("the rows marked platform are exactly the frozen list of keys no customer route writes", () => {
    const platform = SETTINGS_REGISTRY.filter((r) => r.editableBy === "platform")
      .map((r) => r.key)
      .sort();
    expect(platform).toEqual([...PLATFORM_MODE_FEATURES, ...PLATFORM_OTHER].sort());
  });
});
