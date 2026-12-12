/**
 * W-1962 Q1: "who can change it", the API-owned copies. The shared rows (`@routeflow/types`
 * `SETTINGS_REGISTRY`) are the page's list; these copies are the server's, pinned equal to them by
 * `setting-editable-by.parity.spec.ts` (L-151):
 *  - `PolicyEntry.editableBy`           one per policy key (policy-registry.ts);
 *  - `FeatureDef.config.editableBy`     one per mode feature (billing/feature-registry.ts);
 *  - `PLATFORM_ONLY_SETTING_KEYS`       the `systemConfig` and `tenantConfig` keys only we change.
 * W1a changed nothing for any customer: each value equals today's guard. W1b adds the refusal: `assertTenantWritable`,
 * called by every customer writer of a setting store (`setting-writers.census.spec.ts` fails a writer that neither calls it
 * nor is listed exempt). The 403 code is `API_ERROR_CODES.SETTING_PLATFORM_ONLY`, one entry in the shared and API lists.
 */
import { ForbiddenException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";

/** Who is writing: a customer through a customer route, or the back office. Always named by the caller, never defaulted. */
export type SettingActorKind = "customer" | "platform";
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

/**
 * Refuse a write the actor may not make. `keys` are the rows about to be written; `platformOnly` says whether one is
 * "Only we change" (the default reads `PLATFORM_ONLY_SETTING_KEYS`; policy and feature config pass their own copy).
 * A `kind` that is not exactly "customer" or "platform" is refused for every key (fails closed, never open); a
 * "platform" actor may write any row. Throws 403 `SETTING_PLATFORM_ONLY` before anything is written.
 */
export function assertTenantWritable(
  keys: readonly string[],
  kind: SettingActorKind,
  platformOnly: (key: string) => boolean = (k) => PLATFORM_ONLY_SETTING_KEYS.has(k),
): void {
  if (kind === "platform") return;
  const blocked = kind === "customer" ? keys.filter(platformOnly) : [...keys];
  if (kind === "customer" && blocked.length === 0) return;
  throw new ForbiddenException({
    statusCode: 403,
    code: API_ERROR_CODES.SETTING_PLATFORM_ONLY,
    message:
      kind === "customer"
        ? "This setting is set by RouteFlow for your business. Ask us to change it."
        : "A setting write must say who is making it.",
    keys: blocked,
  });
}
