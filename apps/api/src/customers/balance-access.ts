import { UserRole, type OperatorPermissionGroup } from "@prisma/client";
import type { PrismaService } from "../prisma/prisma.service";
import { operatorDeniedGroups } from "../auth/permissions/operator-denied-groups";
import type { PermissionPrincipal } from "../auth/permissions/operator-permissions.service";

/**
 * IF-5a: the groups that open a customer's statement, any-of. The statement routes in `customers.controller.ts` carry
 * this as a literal (`@RequirePermission("FINANCE", "CUSTOMERS")`, which the permission discovery reads from source), and
 * `balance-access.spec.ts` pins every one of them to this constant. The customers list and its CSV show a balance only to
 * a caller who could open that statement.
 */
export const STATEMENT_READ_GROUPS: readonly OperatorPermissionGroup[] = ["FINANCE", "CUSTOMERS"];

/**
 * Pure. TENANT_ADMIN and SUPER_ADMIN always; an OPERATOR unless every statement group is denied; any other role never.
 */
export function mayReadCustomerBalance(
  role: string | null | undefined,
  deniedGroups: readonly string[],
): boolean {
  if (role === UserRole.TENANT_ADMIN || role === UserRole.SUPER_ADMIN) return true;
  if (role !== UserRole.OPERATOR) return false;
  return STATEMENT_READ_GROUPS.some((g) => !deniedGroups.includes(g));
}

/**
 * May this caller see customers' open balances? The deny list is read live (`operatorDeniedGroups`, no read for an admin)
 * and enforced whatever the global permissions mode, like the price-edit answer. No principal, or an operator with no
 * user row, is `false` (fails closed). Computed once per request by the list and the export.
 */
export async function customerBalanceReadable(
  prisma: PrismaService,
  user: PermissionPrincipal | null | undefined,
): Promise<boolean> {
  if (!user) return false;
  return mayReadCustomerBalance(user.role, await operatorDeniedGroups(prisma, user));
}
