import type { EffectiveFeature, FeatureRegistryRow } from "@routeflow/types";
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
  reg("recurring_invoices", "Repeat invoices"),
  reg("forecasting", "Forecasting"),
  reg("routes", "Routes and drivers"),
  reg("buyer_portal", "Buyer portal"),
  reg("commissions", "Commissions"),
  reg("developer_mode", "Developer mode", { internal: true }),
  reg("flag.units_v2", "Units v2", { purpose: "release" }),
];

export const EFFECTIVE: EffectiveFeature[] = [
  eff("recurring_invoices"),
  eff("forecasting", {
    serving: true,
    source: "ADDON_SKU",
    billing: { charged: true, sku: "forecasting" },
  }),
  eff("routes", { serving: true, source: "PRESET", state: "needs_setup" }),
  eff("buyer_portal", {
    serving: true,
    source: "OVERRIDE_GRANT",
    detail: {
      planKey: "TEST_PLAN",
      catalogVersionId: "cat-1",
      enforced: true,
      expiresAt: inDays(3),
    },
  }),
  eff("commissions", {
    source: "OVERRIDE_DENY",
    detail: { planKey: "TEST_PLAN", catalogVersionId: "cat-1", enforced: true, expiresAt: null },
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

export const SNAPSHOT: SetupSnapshot = {
  effective: EFFECTIVE,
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
