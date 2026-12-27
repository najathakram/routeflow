// Feature-grants v2 (PR-2) — tenant Feature Console API client. Mirrors the existing
// platform-admin fetch pattern (plain async functions over `superAdminClient`, no TanStack
// Query — see lib/api/platform-pricing.ts). Endpoints come from brief A's contract
// (`local-assets/handoff/2026-09-17/fg-build/brief-A.md`); the `feature-config` write is brief
// C's endpoint and does not exist yet.
import { superAdminClient } from "@/lib/admin-api";
import type {
  EffectiveFeature,
  EntitlementsMode,
  FeatureConfigWriteRequest,
  FeatureConfigWriteResponse,
  FeatureDiffRow,
  FeaturePreviewRequest,
  FeaturePreviewResponse,
  FeatureRegistryRow,
  TenantEffectiveFeaturesResponse,
} from "@/app/(platform-admin)/admin/tenants/[id]/_features/types";

/** `GET /platform-admin/features/registry` — tenant-agnostic; areas/keys/modes come from here. */
export async function fetchFeatureRegistry(): Promise<FeatureRegistryRow[]> {
  const res = await superAdminClient.get("/platform-admin/features/registry");
  return res.data;
}

/** `GET /platform-admin/tenants/:id/features/effective` — the full per-key trace for one tenant.
 *  The response is a `{ effective: [...] }` wrapper, not a bare array — unwrap it here so every
 *  caller keeps working with a plain `EffectiveFeature[]`. */
export async function fetchTenantFeaturesEffective(tenantId: string): Promise<EffectiveFeature[]> {
  return (await fetchTenantFeaturesRead(tenantId)).effective;
}

/** The whole wrapper: rows plus the recently ended exceptions and the two windows (W-1954 A1b). */
export async function fetchTenantFeaturesRead(
  tenantId: string,
): Promise<TenantEffectiveFeaturesResponse> {
  const res = await superAdminClient.get<TenantEffectiveFeaturesResponse>(
    `/platform-admin/tenants/${tenantId}/features/effective`,
  );
  return res.data;
}

/** `GET /platform-admin/features/diffs?tenantId=` — this tenant's unexplained-diff count (item 4). */
export async function fetchTenantFeatureDiffs(tenantId: string): Promise<FeatureDiffRow[]> {
  const res = await superAdminClient.get("/platform-admin/features/diffs", {
    params: { tenantId },
  });
  return res.data;
}

/** `GET /platform-admin/entitlements/mode` — shadow/live, shown read-only in the tab header. */
export async function fetchEntitlementsMode(): Promise<{ mode: EntitlementsMode }> {
  const res = await superAdminClient.get("/platform-admin/entitlements/mode");
  return res.data;
}

/**
 * `POST /platform-admin/tenants/:id/features/preview` — writes nothing; every write path
 * (tier, override, mode) calls this first so preview == the diff the follow-up apply sends.
 */
export async function previewTenantFeatures(
  tenantId: string,
  request: FeaturePreviewRequest,
): Promise<FeaturePreviewResponse> {
  const res = await superAdminClient.post(
    `/platform-admin/tenants/${tenantId}/features/preview`,
    request,
  );
  return res.data;
}

/** `GET /platform-admin/tenants/:id/feature-config/:key`: one setting's mode state. */
export async function readTenantFeatureConfig(
  tenantId: string,
  featureKey: string,
): Promise<FeatureConfigWriteResponse> {
  const res = await superAdminClient.get(
    `/platform-admin/tenants/${tenantId}/feature-config/${featureKey}`,
  );
  return res.data;
}

/** `PUT /platform-admin/tenants/:id/feature-config/:key` (brief C, #837, landed). Response is
 *  `FeatureModeState` directly — no wrapper. */
export async function writeTenantFeatureConfig(
  tenantId: string,
  featureKey: string,
  request: FeatureConfigWriteRequest,
): Promise<FeatureConfigWriteResponse> {
  const res = await superAdminClient.put(
    `/platform-admin/tenants/${tenantId}/feature-config/${featureKey}`,
    request,
  );
  return res.data;
}

// ─── B2b: Feature Console "Enable as add-on" action ───────────────────────────
//
// The console's per-row "Customise" button only ever writes an unbilled COMP
// feature-override (the retired FeatureOverridesSection). The legacy
// AVAILABLE_ADDONS toggle cards (being deleted) were the only UI that could create a
// real, Stripe-billed TenantAddon via POST .../addons/enable — these two functions give
// the console's "Enable as add-on" action that same endpoint, unchanged.

/** `GET /platform-admin/tenants/:id/billing` — used here only for its `stripeConfigured`
 *  flag, so the enable-as-add-on modal knows whether to offer a Stripe price field or
 *  state this will be a free grant. */
export async function fetchTenantBillingInfo(tenantId: string): Promise<{
  stripeConfigured: boolean;
}> {
  const res = await superAdminClient.get(`/platform-admin/tenants/${tenantId}/billing`);
  return { stripeConfigured: !!res.data?.stripeConfigured };
}

/** `POST /platform-admin/tenants/:id/addons/enable` — same endpoint/DTO the legacy toggle
 *  cards posted to; omit `stripePriceId` for an explicit free grant.
 *
 *  `acknowledgeUnmetRequires` (B524 prep): the operator's explicit "I understand and want to
 *  enable it anyway" checkbox when `EnableAddonModal` shows an unmet-requires warning. Purely
 *  additive — the server ignores this field until B524's requires enforcement ships; absent or
 *  false means "enforce", true means "operator acknowledged". Same field name is used on the
 *  override-create DTO (`CreateFeatureOverrideDto`) so the two write paths never drift. */
export async function enableTenantAddon(
  tenantId: string,
  addonKey: string,
  stripePriceId?: string,
  acknowledgeUnmetRequires?: boolean,
  comp?: boolean,
): Promise<unknown> {
  const res = await superAdminClient.post(`/platform-admin/tenants/${tenantId}/addons/enable`, {
    addonKey,
    ...(stripePriceId ? { stripePriceId } : {}),
    ...(acknowledgeUnmetRequires ? { acknowledgeUnmetRequires } : {}),
    // SA-693: an explicit free grant is a COMP (isComp true: never billed). Sent only when true, so a
    // billed or unflagged call stays a normal enable; the server never infers it from a missing price.
    ...(comp ? { comp: true } : {}),
  });
  return res.data;
}
