import { UserRole } from "@prisma/client";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { operatorDeniedGroups } from "../auth/permissions/operator-denied-groups";
import { isAdminInTenant } from "../common/admin-in-tenant";
import { PolicyService } from "../policy/policy.service";
import type { IssuedEditBy } from "../policy/policy-registry";
import type { PrismaService } from "../prisma/prisma.service";

/**
 * IF-2c: who may edit an issued invoice. The tenant chooses with the `invoicing.issuedEditBy` policy:
 *  - `staff` (the default; owner 12-23 "Yes, admin can switch off"): a tenant admin, or an OPERATOR of this tenant who
 *    holds the Orders or the Finance group;
 *  - `admins`: a tenant admin only (`isAdminInTenant`);
 *  - `admins-and-finance`: a tenant admin, or an OPERATOR of this tenant who holds the Finance group.
 * An OPERATOR with "Change sent invoices" (`ISSUED_EDIT`) switched off is refused under every value.
 *
 * `mayEditIssuedInvoice` is the ONE answer, and it replaces the bare admin check inside the invoice edit decider (the
 * detail read's `editAction`, the save's mode and its gate under the lock, and the invoice-led sale translator) and in an
 * invoice-led sale's delivered-line correction (`mayCorrectIssued`, R-1158), so the Edit button and the save can never
 * disagree. `isAdminInTenant` stays the one admin predicate for the overpay allowance and the filed-month mode. Both
 * definitions are pinned to one each.
 *
 * Both inputs are read live on every request (the way price edits are, auth/permissions/price-edit.ts): the policy
 * through a fresh `PolicyService` (no cross-request cache) and the operator's denied groups from the user row. The rule
 * is enforced here whatever the global permissions mode is set to; the mode is not an input. A tenant admin passes with
 * no read; a driver, a customer, a super admin without a support session and a caller with no tenant are refused with
 * no read. The policy is read before the user row, so under `admins` an operator costs one read.
 *
 * Callers compute it ONCE per request, before any transaction, and pass the boolean in.
 */
export async function mayEditIssuedInvoice(
  /** The request's PrismaService (typed by the two members callers already hold). */
  prisma: { forTenant(): unknown; getTenantId(): string | null | undefined },
  actor: Pick<JwtPayload, "sub" | "role"> | null | undefined,
  requestTenantId: string | null | undefined,
  onOrder?: boolean, // W-2915: the order door ignores the switch; it judges by what a sent invoice becomes
): Promise<boolean> {
  if (isAdminInTenant(actor, requestTenantId)) return true;
  if (!actor?.sub || actor.role !== UserRole.OPERATOR || !requestTenantId) return false;
  const policies = new PolicyService(prisma as unknown as PrismaService);
  const raw: unknown = await policies.resolve(requestTenantId, "invoicing.issuedEditBy");
  // Fail closed: anything but an exact widening value reads as admins only.
  const setting: IssuedEditBy = raw === "staff" || raw === "admins-and-finance" ? raw : "admins";
  if (setting === "admins") return false;
  const denied = await operatorDeniedGroups(prisma as unknown as PrismaService, {
    sub: actor.sub,
    role: UserRole.OPERATOR,
    tenantId: requestTenantId,
  });
  const held = onOrder ? denied.filter((g) => g !== "ISSUED_EDIT") : denied;
  return issuedEditAllowed(actor.role, requestTenantId, setting, held);
}

/** The pure rule behind `mayEditIssuedInvoice`, for one role, tenant, setting and set of denied groups. */
export function issuedEditAllowed(
  role: string | null | undefined,
  requestTenantId: string | null | undefined,
  setting: IssuedEditBy,
  deniedGroups: readonly string[],
): boolean {
  if (isAdminInTenant({ role }, requestTenantId)) return true;
  if (role !== UserRole.OPERATOR || !requestTenantId || deniedGroups.includes("ISSUED_EDIT"))
    return false;
  const money = !deniedGroups.includes("FINANCE");
  if (setting === "staff") return money || !deniedGroups.includes("ORDERS");
  return setting === "admins-and-finance" && money;
}

/** W-2915: an admin switched "Change sent invoices" off for this person. It counts on every page (owner 12-26). */
export async function issuedEditSwitchedOff(
  prisma: Parameters<typeof mayEditIssuedInvoice>[0],
  actor: { sub?: string; role?: string } | null | undefined,
  requestTenantId: string | null | undefined,
): Promise<boolean> {
  if (!actor?.sub || actor.role !== UserRole.OPERATOR || !requestTenantId) return false;
  // The stored switch itself, not the deny list: that one counts a missing row as everything off.
  const row = await (prisma as unknown as PrismaService).user.findFirst({
    where: { id: actor.sub, tenantId: requestTenantId, deletedAt: null },
    select: { deniedPermissionGroups: true },
  });
  return row?.deniedPermissionGroups?.includes("ISSUED_EDIT") ?? false;
}
