import type { Logger } from "@nestjs/common";
import { assertAmbientTenant } from "../common/ambient-tenant";
import type { EntitlementsService } from "../billing/entitlements.service";
import { CREDIT_LIMIT_MODE_VALUES, type CreditLimitMode } from "../policy/policy-registry";
import type { PolicyService } from "../policy/policy.service";
import type { PrismaService } from "../prisma/prisma.service";
import { isCreditLimitCheckEnabled } from "./credit-limit-guard";

/**
 * W-1963: the ONE place that reads how a business's credit limit is applied (`credit.limitMode`). The site table and the
 * verdict function join it here in C1b; this slice carries the reader only.
 */

/** What the reader needs: the service's own collaborators, passed in (no ambient tenant is assumed on a cron). */
export interface CreditModeDeps {
  prisma: Pick<PrismaService, "getTenantId">;
  entitlements: Pick<EntitlementsService, "hasFlag">;
  logger: Pick<Logger, "error">;
  /** Absent only where a spec builds no policy store: read as unset, which is today's behaviour. */
  policies?: Pick<PolicyService, "resolve">;
}

/**
 * What a site does with the mode: "unset" (nothing stored: today), "off", "watch", "block". A stored mode on a business whose
 * plan does not run the credit check is "off" here (it is not judged), while `stored` still reports what is on file.
 */
export type CreditModeVerdict = CreditLimitMode | "unset";

export interface ResolvedCreditMode {
  /** What is stored for the tenant: null = nothing stored (today). Reported even when not applied (never hidden). */
  stored: CreditLimitMode | null;
  /** The existing plan rule (`creditLimitCheckApplies`, through `isCreditLimitCheckEnabled`): does the check run at all. */
  applied: boolean;
  /** What a site acts on: the stored mode when the check applies, else "off". */
  mode: CreditModeVerdict;
}

/** A stored value that is not one of the three modes reads as unset (null), never as a mode. */
function asCreditMode(value: unknown): CreditLimitMode | null {
  return CREDIT_LIMIT_MODE_VALUES.find((m) => m === value) ?? null;
}

/**
 * The tenant's credit limit mode. Runs BEFORE any transaction opens (the plan rule may read the tenant on its own pooled
 * connection) and carries an EXPLICIT `tenantId` (L-124: with no ambient tenant the cron relies on it), refusing one that
 * disagrees with the ambient tenant. `PolicyService.resolve` never throws: an unreadable store is the default (null = today).
 */
export async function resolveCreditMode(
  deps: CreditModeDeps,
  tenantId: string,
): Promise<ResolvedCreditMode> {
  assertAmbientTenant(deps.prisma, tenantId, "resolveCreditMode");
  const { policies } = deps;
  const stored = policies
    ? asCreditMode(await policies.resolve(tenantId, "credit.limitMode"))
    : null;
  const applied = await isCreditLimitCheckEnabled(deps, tenantId);
  return { stored, applied, mode: applied ? (stored ?? "unset") : "off" };
}
