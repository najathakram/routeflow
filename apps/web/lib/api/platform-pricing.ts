// Platform-admin billing pricing: catalog-driven Stripe prices + per-tenant custom fees.
// Mirrors the existing platform-admin fetch pattern (plain async functions over
// `superAdminClient`, called from component-local state — this area has no TanStack Query).
// Backing endpoints: WP2/WP3 of `.claude/pipeline/plans/2026-08-21-platform-billing-pricing.md`
// (`PlatformPricingService` + `platform-admin.controller.ts`).
import { API_ERROR_CODES } from "@routeflow/types";
import { superAdminClient } from "@/lib/admin-api";
import type { CoveredDays, HandPayment } from "@/lib/activation-error-copy";

export type BillingInterval = "month" | "year";

/** `PlatformPricingService.resolveTenantPricing` output. */
export interface TenantPricingResolution {
  planKey: string;
  planName: string;
  monthly: number;
  annual: number;
  source: "override" | "catalog";
  currency: string;
}

/**
 * `GET /platform-admin/tenants/:id/billing/pricing` — resolution + live-subscription
 * context. The resolved figures are NULL (`resolvable: false`) for a plan the catalog
 * can't price (ENTERPRISE / isCustom with no custom fee yet); the endpoint still returns
 * the raw override columns + subscription state so the custom-fee form stays usable.
 */
export interface TenantPricingResponse {
  /** Payments recorded by hand (W-3061): the last one, and the days a new one would cover. Absent on an older API. */
  handPayments?: {
    lastPaymentId: string | null;
    last: HandPayment | null;
    covers: Record<string, { add: CoveredDays; replace: CoveredDays | null }>;
    /** Why Record would refuse any payment now, null when it wouldn't. */
    refused: string | null;
  };
  resolvable: boolean;
  planKey: string | null;
  planName: string | null;
  monthly: number | null;
  annual: number | null;
  source: "override" | "catalog" | null;
  currency: string;
  /** A scheduled move to another package. Absent on an older API. */
  scheduled?: { planKey: string; monthly: number | null; effectiveAt: string } | null;
  /** The special price of the plan the business is on — prefill the editor from it, never from the resolution. */
  override: { monthly: number | null; annual: number | null };
  /** W-3058: a special price kept for another plan, not used on this one. Absent on older servers. */
  setAside?: { planKey: string; monthly: number | null; annual: number | null } | null;
  /** W-3058: a scheduled move that leaves a price saved here behind. Null: none, or the price goes along. */
  moves?: { planKey: string; planName: string; day: string; monthly: number } | null;
  subscription: {
    stripeSubId: string | null;
    status: "none" | "canceling" | "active";
    periodEnd: string | null;
    billingInterval: BillingInterval | null;
  };
}

/** When a price override takes effect on a live Stripe subscription (`next_cycle` is the default). */
export type PriceOverrideEffective = "next_cycle" | "now_prorated";

/** `BillingService.syncStripeSubscriptionPrice` result. */
export interface PriceSyncResult {
  synced: boolean;
  reason?: string;
  oldAmount?: number;
  newAmount?: number;
  /** The proration mode actually sent to Stripe: `none` even for `now_prorated` on a past-due subscription. */
  proration?: "none" | "create_prorations";
  /** Stripe already billed the new amount, so nothing was sent. */
  unchanged?: boolean;
}

/** `PlatformAdminService.updateTenantPriceOverride` — the resolution flattened with `sync`. */
export interface PriceOverrideUpdateResult extends TenantPricingResolution {
  /** W-3058: set when the price now stored is for another plan. Absent on older servers. */
  setAside?: TenantPricingResponse["setAside"];
  /** W-3058: a waiting move that leaves the price just stored behind. Absent on older servers. */
  moves?: TenantPricingResponse["moves"];
  sync: PriceSyncResult;
}

export interface PlanPriceFanoutResult {
  planKey: string;
  monthlyPrice: number;
  annualPrice: number | null;
  updated: number;
  synced: number;
  /** Of `synced`, how many were already at this price (nothing sent to Stripe). Absent on older servers. */
  unchanged?: number;
  failed: number;
}

/** `GET /platform-admin/plans/:planKey/price-impact` (R24): who a catalog price edit would re-price, before it is saved. */
export interface PlanPriceImpact {
  planKey: string;
  currentMonthly: number;
  newMonthly: number;
  /** Businesses the edit re-prices: the number the PATCH then reports as `updated`. */
  affected: number;
  /** Businesses on the plan with their own monthly price: not affected. */
  ownPrice: number;
  /** The change in what is billed each month across `affected`, in dollars (negative = less). */
  monthlyDelta: number;
}

/** `PlanDefinition` row as projected by the public catalog (`GET /billing/plans`). Decimal
 *  fields serialize as strings — see plan-catalog.controller.ts. */
export interface PlanCatalogEntry {
  planKey: string;
  name: string;
  monthlyPrice: string | null;
  annualPrice: string | null;
  isCustom: boolean;
  sortOrder: number;
}

export interface PlanCatalogResponse {
  version: string | number;
  effectiveAt: string | null;
  plans: PlanCatalogEntry[];
}

function errorMessage(err: unknown, fallback: string): string {
  return (
    (
      err as { response?: { data?: { message?: string | string[] } } }
    )?.response?.data?.message?.toString() ?? fallback
  );
}

export { errorMessage as platformPricingErrorMessage };

/**
 * SA-832b: the back-office checkout (POST /platform-admin/tenants/:id/billing/checkout) refused because the tenant is
 * locked by an admin (the API's TENANT_ADMIN_LOCKED). ADMIN-facing wording - what to do - not the tenant's sentence.
 */
const TENANT_LOCKED_BY_ADMIN_COPY = "This tenant is locked by an admin; change its status first.";

/** Fixed copy for an admin-created checkout refused in the window before the 1st (the API's CHECKOUT_ANCHOR_WINDOW). */
const CHECKOUT_REOPENS_SOON_COPY = "Payment opens again in a few minutes.";

/**
 * The admin "Create checkout session" failure: the anchor window gets FIXED copy plus the browser-local time of the
 * `retryAt` field (never the server's message); every other failure keeps the existing message path.
 */
export function tenantCheckoutErrorMessage(err: unknown): string {
  const body = (err as { response?: { data?: { code?: unknown; retryAt?: unknown } } } | undefined)
    ?.response?.data;
  if (body?.code === API_ERROR_CODES.CHECKOUT_ANCHOR_WINDOW) {
    const retryAt = new Date(typeof body.retryAt === "string" ? body.retryAt : NaN);
    return Number.isNaN(retryAt.getTime())
      ? CHECKOUT_REOPENS_SOON_COPY
      : `Payment opens again at ${retryAt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
  }
  if (body?.code === API_ERROR_CODES.TENANT_ADMIN_LOCKED) return TENANT_LOCKED_BY_ADMIN_COPY;
  return errorMessage(err, "Failed to create checkout session");
}

export async function fetchTenantPricing(
  tenantId: string,
  timeout?: number,
): Promise<TenantPricingResponse> {
  const res = await superAdminClient.get(`/platform-admin/tenants/${tenantId}/billing/pricing`, {
    timeout,
  });
  return res.data;
}

export async function updateTenantPriceOverride(
  tenantId: string,
  body: {
    monthly?: number | null;
    annual?: number | null;
    effective?: PriceOverrideEffective;
    /** W-3058: the plan the price is for, when the person picked one. An older server refuses this and `shownOn`. */
    planKey?: string;
    /** W-3058: the plan the form showed: the business may have moved since. */
    shownOn?: string;
    /** AUTOPAY-1 PR-A4: false skips the fee-change email for this one change; missing means yes. */
    notify?: boolean;
  },
): Promise<PriceOverrideUpdateResult> {
  const res = await superAdminClient.patch(
    `/platform-admin/tenants/${tenantId}/billing/price-override`,
    body,
  );
  return res.data;
}

export async function createTenantCheckout(
  tenantId: string,
  interval: BillingInterval = "month",
): Promise<{ checkoutUrl: string }> {
  const res = await superAdminClient.post(`/platform-admin/tenants/${tenantId}/billing/checkout`, {
    interval,
  });
  return res.data;
}

export async function fetchPlanCatalog(): Promise<PlanCatalogResponse> {
  const res = await superAdminClient.get(`/billing/plans`);
  return res.data;
}

/**
 * SA-1100 §2: `body.code` of the 409 a plan price edit answers when the number of businesses it would re-price is no longer
 * the `expectedAffected` the admin confirmed (the API's PLAN_PRICE_IMPACT_CHANGED, defined in
 * `platform-admin/plan-price-impact.ts`). Nothing was saved; the dialog fetches the count again.
 */
const PLAN_PRICE_IMPACT_CHANGED = "PLAN_PRICE_IMPACT_CHANGED";

export function isPlanPriceImpactChanged(err: unknown): boolean {
  const res = (err as { response?: { status?: unknown; data?: { code?: unknown } } } | undefined)
    ?.response;
  return res?.status === 409 && res?.data?.code === PLAN_PRICE_IMPACT_CHANGED;
}

export async function updatePlanPrices(
  planKey: string,
  body: { monthly: number; annual?: number | null; expectedAffected: number },
): Promise<PlanPriceFanoutResult> {
  const res = await superAdminClient.patch(`/platform-admin/plans/${planKey}/prices`, body);
  return res.data;
}

/** R24: read-only. How many businesses a monthly price edit would re-price, and the monthly total. */
export async function fetchPlanPriceImpact(
  planKey: string,
  monthly: number,
): Promise<PlanPriceImpact> {
  const res = await superAdminClient.get(`/platform-admin/plans/${planKey}/price-impact`, {
    params: { monthly },
  });
  return res.data;
}

/**
 * W-1338 PR-2: the one open payment link of a business (SA-1267 rule 2), read from Stripe by the API. `null` when none is
 * open. The URL lives only in the caller's component state: it is never logged, toasted or stored.
 */
export interface OpenPaymentLink {
  kind: "card" | "catch_up";
  url: string;
  expiresAt: string;
}

export async function fetchOpenPaymentLink(tenantId: string): Promise<OpenPaymentLink | null> {
  const res = await superAdminClient.get(`/platform-admin/tenants/${tenantId}/billing/open-link`);
  // Nest answers a null result with an empty body, which axios hands back as "": only an object with a url is a link.
  const d = res.data as Partial<OpenPaymentLink> | string | null | undefined;
  return d && typeof d === "object" && typeof d.url === "string" ? (d as OpenPaymentLink) : null;
}

export async function cancelOpenPaymentLink(tenantId: string): Promise<void> {
  await superAdminClient.post(`/platform-admin/tenants/${tenantId}/billing/open-link/cancel`);
}
