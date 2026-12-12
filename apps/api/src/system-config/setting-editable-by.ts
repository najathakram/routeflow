/**
 * W-1962 Q1: "who can change it", the API-owned copies. The shared rows (`@routeflow/types`
 * `SETTINGS_REGISTRY`) are the page's list; these copies are the server's, pinned equal to them by
 * `setting-editable-by.parity.spec.ts` (L-151):
 *  - `PolicyEntry.editableBy`           one per policy key (policy-registry.ts);
 *  - `FeatureDef.config.editableBy`     one per mode feature (billing/feature-registry.ts);
 *  - `PLATFORM_ONLY_SETTING_KEYS`       the `systemConfig` and `tenantConfig` keys only we change.
 * W1a changes nothing for any customer: each value equals today's guard. The refusal (403
 * `SETTING_PLATFORM_ONLY`) and its helper arrive in W1b.
 */
// A literal copy of the shared constant: the API's compiled entry cannot value-import @routeflow/types
// (no-runtime-workspace-imports.spec.ts); the parity spec pins it equal.
export const SETTING_PLATFORM_ONLY_CODE = "SETTING_PLATFORM_ONLY";
export type { SettingEditableBy } from "@routeflow/types";

/** SystemConfig and TenantConfig keys no customer route writes (exact keys; no prefix rows are platform-only). */
export const PLATFORM_ONLY_SETTING_KEYS: ReadonlySet<string> = new Set([
  "credit_limit.enforce_delivery",
  "credit_limit.enforce_new_orders",
  "pricing.tierRules",
  "receipts.email.perAddressPerDay",
  "receipts.email.perOrder",
  "receipts.email.perTenantPerDay",
  "units.invoiceUnit",
  "units.orderUnit",
]);
