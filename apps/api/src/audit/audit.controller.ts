import { BadRequestException, Controller, Get, Logger, Query, UseGuards } from "@nestjs/common";
import { UserRole, type OperatorPermissionGroup } from "@prisma/client";
import type { AuditEntityType, AuditHistoryPage, AuditReadAccess } from "@routeflow/types";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { Roles } from "../auth/decorators/roles.decorator";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { operatorDeniedGroups } from "../auth/permissions/operator-denied-groups";
import type { PermissionPrincipal } from "../auth/permissions/operator-permissions.service";
import { permissionDeniedException } from "../auth/permissions/permission-errors";
import { RequirePermission } from "../auth/permissions/permission.decorators";
import { maySeeCost } from "../common/cost-fields";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { AUDIT_EVENT_REGISTRY, type AuditEventRule } from "./audit-event-registry";
import { readAuditHistory } from "./audit-history-query";
import { AuditActivityQueryDto, AuditHistoryQueryDto } from "./dto/audit-history-query.dto";

/** Who may read one record type's history: its registry rows' read access (one per entity type, pinned in the spec). */
export const AUDIT_READ_ACCESS_BY_ENTITY: Readonly<Record<string, AuditReadAccess>> =
  Object.fromEntries(
    Object.values(AUDIT_EVENT_REGISTRY as Record<string, AuditEventRule>).map((r) => [
      r.entityType,
      r.readAccess,
    ]),
  );

/**
 * The record's read access, ENFORCED here whatever the global permissions mode (the guard only logs in shadow): a
 * tenant admin always reads; an operator reads a FINANCE or CATALOG record while that group is on, and never a
 * TENANT_ADMIN one (people, settings). The deny list is read live (`operatorDeniedGroups`), as price edits do.
 */
export async function assertMayReadHistory(
  prisma: PrismaService,
  user: JwtPayload,
  entityType: AuditEntityType,
): Promise<void> {
  if (!user.tenantId) throw permissionDeniedException([]);
  const access = AUDIT_READ_ACCESS_BY_ENTITY[entityType];
  if (!access) throw new BadRequestException("This record has no history.");
  if (user.role === UserRole.TENANT_ADMIN || user.role === UserRole.SUPER_ADMIN) return;
  if (user.role !== UserRole.OPERATOR || "role" in access) throw permissionDeniedException([]);
  const group = access.group as OperatorPermissionGroup;
  if ((await operatorDeniedGroups(prisma, user)).includes(group))
    throw permissionDeniedException([group]);
}

/**
 * W-2234: the cost reads (the `@CostRead` interceptor and the services it shares a request with) read the deny list
 * once per request. JwtStrategy builds a fresh principal per request, so the principal (with the prisma client it was
 * read through) is the request's key; a failed read is dropped, never remembered. Every other reader stays live.
 */
const denied = new WeakMap<
  object,
  { prisma: PrismaService; read: Promise<OperatorPermissionGroup[]> }
>();
function deniedOnce(prisma: PrismaService, user: JwtPayload | PermissionPrincipal) {
  let held = denied.get(user);
  if (!held || held.prisma !== prisma) {
    const read = operatorDeniedGroups(prisma, user);
    held = { prisma, read };
    denied.set(user, held);
    read.catch(() => denied.delete(user));
  }
  return held.read;
}

/**
 * R13 (R-715): whether this caller may see cost rows: the one cost-access rule, the deny list read live. A deny list that
 * cannot be read hides cost (fail closed). W-2234: the inventory, product, uploads and `@CostRead` reads all ask here.
 */
export async function mayReadCostRows(
  prisma: PrismaService,
  user: Pick<JwtPayload, "sub" | "tenantId" | "role"> | undefined,
): Promise<boolean> {
  if (!user) return false;
  try {
    return maySeeCost({ role: user.role, deniedGroups: await deniedOnce(prisma, user) });
  } catch (err) {
    new Logger("mayReadCostRows").warn(
      `deny list not read, cost hidden (${(err as Error)?.message})`,
    );
    return false;
  }
}

/** W-2234: an admin, or an operator holding at least one of `groups`; a deny list that cannot be read refuses. */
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

/**
 * W-1504 PR-7a-2 (R13): History and Activity. Staff only: a buyer, a driver-only account or no token never reaches
 * either route. TENANT_ADMIN satisfies `@Roles(OPERATOR)`.
 */
@Controller("audit")
@UseGuards(JwtAuthGuard, RolesGuard)
export class AuditController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantCtx: TenantContextService,
  ) {}

  @Get("history")
  @Roles(UserRole.OPERATOR)
  @RequirePermission("FINANCE", "CATALOG")
  async history(
    @CurrentUser() user: JwtPayload,
    @Query() q: AuditHistoryQueryDto,
  ): Promise<AuditHistoryPage> {
    await assertMayReadHistory(this.prisma, user, q.entityType);
    return readAuditHistory(this.prisma, {
      tenantId: user.tenantId!,
      tenantContext: this.tenantCtx,
      entity: { type: q.entityType, id: q.entityId },
      cursor: q.cursor,
      limit: q.limit,
      costVisible: await mayReadCostRows(this.prisma, user),
    });
  }

  @Get("activity")
  @Roles(UserRole.TENANT_ADMIN)
  async activity(
    @CurrentUser() user: JwtPayload,
    @Query() q: AuditActivityQueryDto,
  ): Promise<AuditHistoryPage> {
    if (!user.tenantId) throw permissionDeniedException([]);
    const from = q.from ? new Date(q.from) : undefined;
    const to = q.to ? new Date(q.to) : undefined;
    if (from && to && from > to)
      throw new BadRequestException("The start date is after the end date.");
    return readAuditHistory(this.prisma, {
      tenantId: user.tenantId!,
      tenantContext: this.tenantCtx,
      area: q.area,
      actorId: q.actorId,
      from,
      to,
      cursor: q.cursor,
      limit: q.limit,
      costVisible: await mayReadCostRows(this.prisma, user),
    });
  }
}
