import type { CostDisplay, PolicyKey } from "../policy/policy-registry";

/**
 * W-3689 (owner, 12-15): a NEW business starts with costs hidden behind the eye. Written as its stored choice at creation;
 * an existing business has no row and keeps the registry default ("standard"). Same two callers, same pin as below.
 */
export const newTenantCostDisplay = (tenantId: string) => ({
  tenantId,
  key: "pricing.costDisplay" satisfies PolicyKey,
  scopeType: "TENANT" as const,
  value: "hidden" satisfies CostDisplay,
  reason: "Default for a new business",
});

/**
 * The TenantConfig row a NEW business is created with (B1660 PR-3d, R-1617).
 *
 * Owner ruling ~15:35Z 2026-12-04: "New ON, existing OFF". A new business starts with "Automatically apply credits"
 * ON (`creditAutoApplyOnSend`, which now covers both directions: a new credit memo is used on the oldest unpaid
 * invoices, and a new invoice uses credit already on the account). Existing businesses keep their value.
 *
 * The default lives here, in code, at tenant creation, and not on the column: a column default of true would also turn
 * the setting ON for every existing tenant that has no TenantConfig row yet (they get one later through an upsert's
 * create branch). Both production creation sites call this helper; `new-tenant-config.spec.ts` pins that.
 * All three arguments are required so the compiler checks every caller.
 */
export function newTenantConfigData(args: {
  tenantId: string;
  businessName: string;
  timezone: string;
}): {
  tenantId: string;
  businessName: string;
  timezone: string;
  creditAutoApplyOnSend: true;
} {
  return {
    tenantId: args.tenantId,
    businessName: args.businessName,
    timezone: args.timezone,
    creditAutoApplyOnSend: true,
  };
}
