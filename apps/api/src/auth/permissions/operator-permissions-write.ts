import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { OperatorPermissionGroup, UserRole } from "@prisma/client";
import { GROUP_INTRODUCED, type OperatorPermissionsView } from "@routeflow/types";
import { requestAuditActor } from "../../audit/request-actor";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { PrismaService } from "../../prisma/prisma.service";
import {
  USER_EVENTS,
  auditUserChanges,
  lockUserForAudit,
  readUserForAudit,
} from "../../users/people-audit";
import { permissionsVersionConflictException } from "./permission-errors";
import {
  ALL_PERMISSION_GROUPS,
  PERMISSIONS_MODE,
  groupsFromDenied,
} from "./operator-permissions.service";

/** The group that stays locked ON until the Counter switch exists (SA-1548 A1; T3b deletes this). */
const LOCKED_ON: OperatorPermissionGroup = "ORDERS";

/**
 * W-1496 T0: an account admin reads and writes one operator's feature groups. The ONLY writer of `deniedPermissionGroups`
 * besides the default-denied push when a person enters the operator role (users.service.ts). Every query is tenant-scoped
 * (the tenant proxy of `tenantTransaction` / `forTenant()`); the compare-and-set on `permissionsVersion` under a row lock is
 * the only lock; the audit row is written in the same transaction.
 */
@Injectable()
export class OperatorPermissionsWriter {
  constructor(private readonly prisma: PrismaService) {}

  /** The operator's held groups and compare-and-set version. 404: not in this tenant. 400: not an operator. */
  async read(userId: string): Promise<OperatorPermissionsView> {
    const row = await this.prisma.forTenant().user.findFirst({
      where: { id: userId, deletedAt: null },
      select: { role: true, deniedPermissionGroups: true, permissionsVersion: true },
    });
    if (!row) throw new NotFoundException("User not found");
    this.assertOperator(row.role);
    return this.view(row);
  }

  async write(
    userId: string,
    body: { granted: OperatorPermissionGroup[]; expectedVersion: number },
  ): Promise<OperatorPermissionsView> {
    if (!body.granted.includes(LOCKED_ON)) {
      throw new ConflictException({
        statusCode: 409,
        code: API_ERROR_CODES.PERMISSION_GROUP_LOCKED,
        message: "Selling & orders can be turned off once the Counter switch arrives.",
      });
    }
    const tenantId = this.prisma.getTenantId();
    return this.prisma.tenantTransaction(async (tx) => {
      const target = await tx.user.findFirst({
        where: { id: userId, deletedAt: null },
        select: { role: true },
      });
      if (!target) throw new NotFoundException("User not found");
      this.assertOperator(target.role);
      const before = await lockUserForAudit(tx, tenantId as string, userId);
      if (before.permissionsVersion !== body.expectedVersion) {
        throw permissionsVersionConflictException(before.permissionsVersion);
      }
      // A group a switch list does not draw (`editable: false`) keeps its stored state: `granted` cannot move it.
      const denied = ALL_PERMISSION_GROUPS.filter((g) =>
        GROUP_INTRODUCED[g].editable
          ? !body.granted.includes(g)
          : before.deniedPermissionGroups.includes(g),
      );
      const same =
        denied.length === before.deniedPermissionGroups.length &&
        denied.every((g) => before.deniedPermissionGroups.includes(g));
      if (same) return this.view(before);
      const { count } = await tx.user.updateMany({
        where: {
          id: userId,
          role: UserRole.OPERATOR,
          permissionsVersion: body.expectedVersion,
        },
        data: { deniedPermissionGroups: denied, permissionsVersion: { increment: 1 } },
      });
      if (count !== 1) throw permissionsVersionConflictException(before.permissionsVersion);
      const after = await readUserForAudit(tx, userId);
      await auditUserChanges(tx, {
        tenantId: tenantId as string,
        userId,
        actor: requestAuditActor(),
        before,
        after,
        events: [USER_EVENTS.permissions],
      });
      return this.view(after);
    });
  }

  private assertOperator(role: string): void {
    if (role !== UserRole.OPERATOR) {
      throw new BadRequestException({
        statusCode: 400,
        code: API_ERROR_CODES.PERMISSIONS_TARGET_NOT_OPERATOR,
        message: "Only an operator has feature switches.",
      });
    }
  }

  private view(row: {
    deniedPermissionGroups: string[];
    permissionsVersion: number;
  }): OperatorPermissionsView {
    return {
      groups: groupsFromDenied(row.deniedPermissionGroups as OperatorPermissionGroup[]),
      version: row.permissionsVersion,
      mode: PERMISSIONS_MODE,
    };
  }
}
