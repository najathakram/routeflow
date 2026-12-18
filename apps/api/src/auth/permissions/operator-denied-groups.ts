import { UserRole } from "@prisma/client";
import type { OperatorPermissionGroup } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import {
  ALL_PERMISSION_GROUPS,
  OperatorPermissionsService,
  type PermissionPrincipal,
} from "./operator-permissions.service";

/**
 * The groups an OPERATOR is denied, read live from the user row (never a JWT claim; remembered for the one request only). Everyone
 * else is `[]`: TENANT_ADMIN and SUPER_ADMIN (impersonation tokens carry TENANT_ADMIN) always pass, and no
 * permissions read is made for them. `effective()` reports groups HELD, so denied = all groups minus held;
 * an OPERATOR with no row holds nothing, so every group is denied (fail closed).
 *
 * Lives here, beside the service it reads through, so the till (live by an owner-ruled slice, BO-07) and the
 * price-edit helper (`price-edit.ts`) share the one deny-list read.
 */
export async function operatorDeniedGroups(
  prisma: PrismaService,
  user: PermissionPrincipal,
): Promise<OperatorPermissionGroup[]> {
  if (user.role !== UserRole.OPERATOR) return [];
  // W-2234: one read per request. JwtStrategy builds a fresh principal object per request, so the principal is the
  // request's key; a failed read is dropped, never remembered (the next ask retries, and fails closed meanwhile).
  let held = perRequest.get(user);
  if (!held || held.prisma !== prisma) {
    const read = readDenied(prisma, user);
    held = { prisma, read };
    perRequest.set(user, held);
    read.catch(() => perRequest.delete(user));
  }
  return held.read;
}

const perRequest = new WeakMap<
  object,
  { prisma: PrismaService; read: Promise<OperatorPermissionGroup[]> }
>();
async function readDenied(prisma: PrismaService, user: PermissionPrincipal) {
  const held = new Set((await new OperatorPermissionsService(prisma).effective(user)).groups);
  return ALL_PERMISSION_GROUPS.filter((group) => !held.has(group));
}
