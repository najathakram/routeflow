import { Injectable } from "@nestjs/common";
import { OperatorPermissionGroup, UserRole } from "@prisma/client";
import type { MyPermissions, PermissionsMode, StaffAccess } from "@routeflow/types";
import { accessOf, hasPrices } from "../access/invoices-only";
import { OPERATOR_GRANT_REQUIRED_GROUPS } from "./operator-default-denied";
import { priceEditReported } from "./price-edit-answer";
import { PrismaService } from "../../prisma/prisma.service";

/** The mode `GET /users/me/permissions` reports. Always "shadow" in this release: the guard only logs. Price edits are enforced regardless of it (price-edit.ts). */
export const PERMISSIONS_MODE: PermissionsMode = "shadow";

/**
 * Every feature group, in display order. Derived from the Prisma enum so a group added to the schema is
 * covered here the day it lands; `enum-parity.spec.ts` pins the shared client mirror to the same set.
 */
export const ALL_PERMISSION_GROUPS: readonly OperatorPermissionGroup[] =
  Object.values(OperatorPermissionGroup);

/** The minimal principal the predicate needs (a JwtPayload satisfies it). */
export interface PermissionPrincipal {
  sub: string;
  tenantId: string | null;
  role: UserRole;
}

export interface EffectivePermissions {
  groups: OperatorPermissionGroup[];
  version: number;
  /** W-3531: a ready-made access; its holder has no feature group. Absent = no such limit. */
  access?: StaffAccess;
  /** W-3599: the price switch on that access; never set for anyone else. */
  priceEditAllowed?: boolean;
}

/**
 * The groups an operator holds, from the groups an admin switched OFF: every group minus the denied
 * ones, in display order, and minus every grant-required group (`OPERATOR_GRANT_REQUIRED_GROUPS`: no grant
 * record = denied). An empty or missing deny list means every group except those. Unknown values in the input
 * are ignored (they can never be added to the result).
 */
export function groupsFromDenied(
  denied: readonly OperatorPermissionGroup[] | null | undefined,
): OperatorPermissionGroup[] {
  const off = new Set([...(denied ?? []), ...OPERATOR_GRANT_REQUIRED_GROUPS]);
  return ALL_PERMISSION_GROUPS.filter((group) => !off.has(group));
}

/**
 * The one predicate for "which feature groups does this principal hold". The guard reads it in shadow (logs, never
 * refuses); the price-edit answer reads the same deny list through `operatorDeniedGroups` and does refuse.
 *
 *   TENANT_ADMIN / SUPER_ADMIN -> every group, version 0, no database read.
 *   OPERATOR                   -> every group minus the row's `deniedPermissionGroups` and the grant-required groups.
 *   anyone else                -> none.
 */
@Injectable()
export class OperatorPermissionsService {
  constructor(private readonly prisma: PrismaService) {}

  async effective(user: PermissionPrincipal): Promise<EffectivePermissions> {
    if (user.role === UserRole.TENANT_ADMIN || user.role === UserRole.SUPER_ADMIN) {
      return { groups: [...ALL_PERMISSION_GROUPS], version: 0 };
    }
    if (user.role !== UserRole.OPERATOR || !user.tenantId) {
      return { groups: [], version: 0 };
    }
    // The BASE client with an explicit tenant: the request's tenant context may not be set yet where this
    // runs (guards run before it), so the query never relies on it.
    const row = await this.prisma.user.findFirst({
      where: { id: user.sub, tenantId: user.tenantId, deletedAt: null },
      select: {
        deniedPermissionGroups: true,
        permissionsVersion: true,
        deniedCapabilities: true,
        grantedCapabilities: true,
      },
    });
    if (!row) return { groups: [], version: 0 };
    const access = accessOf(row);
    if (access)
      return {
        groups: [],
        version: row.permissionsVersion,
        access,
        priceEditAllowed: hasPrices(row),
      };
    return {
      groups: groupsFromDenied(row.deniedPermissionGroups),
      version: row.permissionsVersion,
    };
  }

  /** The enforcement mode the guard applies: `shadow` (log would-deny, allow) in this release. */
  mode(): PermissionsMode {
    return PERMISSIONS_MODE;
  }

  /**
   * Does the principal hold at least one of `groups` (the guard's any-of)? An admin always does; an operator whose
   * row is missing, deleted or in another tenant holds none (a stale session is denied).
   */
  async hasAny(
    user: PermissionPrincipal,
    groups: readonly OperatorPermissionGroup[],
  ): Promise<boolean> {
    const { groups: held } = await this.effective(user);
    return groups.some((g) => held.includes(g));
  }

  /** The `GET /users/me/permissions` payload for the caller. */
  async mine(user: PermissionPrincipal): Promise<MyPermissions> {
    const { groups, version, access, priceEditAllowed } = await this.effective(user);
    return {
      role: user.role,
      isAccountAdmin: user.role === UserRole.TENANT_ADMIN || user.role === UserRole.SUPER_ADMIN,
      groups,
      version,
      mode: PERMISSIONS_MODE,
      priceEditAllowed:
        priceEditAllowed || priceEditReported(user.role, groups, ALL_PERMISSION_GROUPS),
      access,
    };
  }
}
