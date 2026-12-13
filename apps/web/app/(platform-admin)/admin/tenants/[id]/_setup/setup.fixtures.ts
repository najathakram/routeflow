import type { EffectiveFeature, EndedFeatureOverride, FeatureRegistryRow } from "@routeflow/types";
import type { TenantPricingResponse } from "@/lib/api/platform-pricing";
import type { SetupSnapshot } from "./types";

/** A fixed noon so "ends this week" never depends on the clock. */
export const NOW = new Date("2026-12-12T12:00:00.000Z");

export function reg(key: string, label: string, over: Partial<FeatureRegistryRow> = {}) {
  return {
    key,
    kind: "boolean",
    area: "selling",
    label,
    description: `${label} description`,
    lifecycle: "ga",
    internal: false,
    purpose: "business",
    category: "what_it_sells",
    keywords: [],
    gate: { via: "none", state: "none" },
    billing: { skus: [] },
    grant: { override: true, plan: true, mode: false },
    ...over,
  } as FeatureRegistryRow;
}

export function eff(key: string, over: Partial<EffectiveFeature> = {}): EffectiveFeature {
  return {
    key,
    area: "selling",
    serving: false,
    resolver: false,
    source: "NONE",
    detail: { planKey: "TEST_PLAN", catalogVersionId: "cat-1", enforced: true },
    billing: { charged: false },
    ...over,
  };
}

const inDays = (n: number) => new Date(NOW.getTime() + n * 86_400_000).toISOString();

/** 5 features in Setup's scope (3 on), one internal row and one release row that never count. */
export const REGISTRY: FeatureRegistryRow[] = [
  reg("recurring_invoices", "Repeat invoices", {
    category: "how_it_gets_paid",
    keywords: ["recurring", "standing invoice", "subscription"],
    ifOff: "Invoices that repeat every month stop being made.",
  }),
  reg("forecasting", "Forecasting", {
    keywords: ["demand", "reorder"],
    ifOff: "Stock forecasts disappear from the reports.",
  }),
  reg("routes", "Routes and drivers", {
    category: "hand_over",
    ifOff: "Orders can't be put on a route or given to a driver.",
    setupSetting: "add a driver",
  }),
  reg("buyer_portal", "Buyer portal", {
    ifOff: "Stores can't sign in to the portal.",
  }),
  reg("commissions", "Commissions", {
    category: "how_it_gets_paid",
    ifOff: "Sales agents stop earning commission.",
  }),
  reg("developer_mode", "Developer mode", { internal: true }),
  reg("flag.units_v2", "Units v2", { purpose: "release" }),
];

const GROWTH = { planKey: "GROWTH", planName: "Growth", on: true };
const NOT_IN_PLAN = { planKey: "GROWTH", planName: "Growth", on: false };

export const EFFECTIVE: EffectiveFeature[] = [
  eff("recurring_invoices", {
    served: false,
    state: "off",
    why: "none",
    actions: ["GRANT"],
    keywords: ["recurring", "standing invoice", "subscription"],
    includedIn: [{ kind: "plan", key: "SCALE", name: "Scale", monthlyPrice: "599.00" }],
    planGives: NOT_IN_PLAN,
  }),
  eff("forecasting", {
    serving: true,
    served: true,
    state: "on",
    why: "addon",
    actions: ["DENY"],
    source: "ADDON_SKU",
    billing: { charged: true, sku: "forecasting" },
    planGives: NOT_IN_PLAN,
  }),
  eff("routes", {
    serving: true,
    served: true,
    source: "PRESET",
    state: "needs_setup",
    why: "plan",
    actions: ["DENY", "SET_UP"],
    planGives: GROWTH,
  }),
  eff("buyer_portal", {
    serving: true,
    served: true,
    state: "on",
    why: "override",
    actions: ["DENY", "CLEAR"],
    planGives: NOT_IN_PLAN,
    source: "OVERRIDE_GRANT",
    detail: {
      planKey: "TEST_PLAN",
      catalogVersionId: "cat-1",
      enforced: true,
      expiresAt: inDays(3),
      reason: "Free trial before moving to Growth",
    },
  }),
  eff("commissions", {
    served: false,
    state: "off",
    why: "override",
    actions: ["GRANT", "CLEAR"],
    planGives: GROWTH,
    source: "OVERRIDE_DENY",
    detail: {
      planKey: "TEST_PLAN",
      catalogVersionId: "cat-1",
      enforced: true,
      expiresAt: null,
      reason: "Part of a deal",
    },
  }),
  eff("developer_mode", { serving: true }),
  eff("flag.units_v2", { serving: true }),
];

export const PRICING: TenantPricingResponse = {
  resolvable: true,
  planKey: "GROWTH",
  planName: "Growth",
  monthly: 99,
  annual: 990,
  source: "override",
  currency: "usd",
  override: { monthly: 99, annual: null },
  subscription: { stripeSubId: null, status: "none", periodEnd: null, billingInterval: null },
};

/** A business on the plan's catalog price: no special price, the resolved figure is the plan's own. */
export const CATALOG_PRICING: TenantPricingResponse = {
  ...PRICING,
  monthly: 199,
  annual: 1990,
  source: "catalog",
  override: { monthly: null, annual: null },
};

/** An exception that ended in the last 30 days: it names how it ended, never "cleared". */
export const ENDED: EndedFeatureOverride[] = [
  {
    featureKey: "recurring_invoices",
    effect: "GRANT",
    kind: "COMP",
    reason: "Holiday test",
    endedAt: "2026-12-01T12:00:00.000Z",
    how: "expired",
  },
];

export const SNAPSHOT: SetupSnapshot = {
  effective: EFFECTIVE,
  recentlyEnded: ENDED,
  inputsHash: "hash-before-0001",
  endingSoonDays: 7,
  registry: REGISTRY,
  pricing: PRICING,
  template: { label: "Wholesale distributor", configured: true },
};

export const TENANT = {
  tenantId: "tenant-1",
  tenantName: "Acme Supply",
  planKey: "GROWTH",
  trialEndsAt: null as string | null,
};
