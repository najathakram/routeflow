import { Logger } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import type { OperatorPermissionGroup } from "@prisma/client";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { operatorDeniedGroups } from "../auth/permissions/operator-denied-groups";
import type { PermissionPrincipal } from "../auth/permissions/operator-permissions.service";
import type { PrismaService } from "../prisma/prisma.service";
import { maySeeCost } from "./cost-fields";

/**
 * W-2234: the cost reads (the `@CostRead` interceptor and the services it shares a request with) read the deny list
 * once per request. JwtStrategy builds a fresh principal per request, so the principal (with the prisma client it was
 * read through) is the request's key; a failed read is dropped, never remembered. Every other reader stays live.
 */
const denied = new WeakMap<
  object,
  { prisma: PrismaService; read: Promise<OperatorPermissionGroup[]> }
>();
function deniedOnce(prisma: PrismaService, user: PermissionPrincipal) {
  let held = denied.get(user);
  if (!held || held.prisma !== prisma) {
    const read = operatorDeniedGroups(prisma, user);
    held = { prisma, read };
    denied.set(user, held);
    read.catch(() => denied.delete(user));
  }
  return held.read;
}

/** May this caller see cost (`maySeeCost`, the one rule)? A deny list that cannot be read hides it (fail closed). */
export async function costVisibleFor(
  prisma: PrismaService,
  user: PermissionPrincipal | undefined,
): Promise<boolean> {
  if (!user) return false;
  try {
    return maySeeCost({ role: user.role, deniedGroups: await deniedOnce(prisma, user) });
  } catch (err) {
    new Logger("costVisibleFor").warn(
      `deny list not read, cost hidden (${(err as Error)?.message})`,
    );
    return false;
  }
}

/** An admin, or an operator holding at least one of `groups`; a deny list that cannot be read refuses. */
export async function mayHoldAnyOf(
  prisma: PrismaService,
  user: JwtPayload | undefined,
  groups: readonly OperatorPermissionGroup[],
): Promise<boolean> {
  if (user?.role === UserRole.TENANT_ADMIN || user?.role === UserRole.SUPER_ADMIN) return true;
  if (user?.role !== UserRole.OPERATOR) return false;
  try {
    const none = await deniedOnce(prisma, user);
    return groups.some((g) => !none.includes(g));
  } catch {
    return false;
  }
}
