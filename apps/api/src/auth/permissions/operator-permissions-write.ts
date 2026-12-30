import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { OperatorPermissionGroup, UserRole } from "@prisma/client";
import type { OperatorPermissionsView, StaffAccess } from "@routeflow/types";
import { requestAuditActor } from "../../audit/request-actor";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { PrismaService } from "../../prisma/prisma.service";
import { accessOf, hasPrices, withAccess, withPrices } from "../access/invoices-only";
import {
  USER_EVENTS,
  auditUserChanges,
  lockUserForAudit,
  readUserForAudit,
} from "../../users/people-audit";
import { OPERATOR_GRANT_REQUIRED_GROUPS } from "./operator-default-denied";
import { ENFORCED_NOW } from "./enforced-now";
import { permissionsVersionConflictException } from "./permission-errors";
import {
  ALL_PERMISSION_GROUPS,
  PERMISSIONS_MODE,
  groupsFromDenied,
} from "./operator-permissions.service";

/**
 * The groups no switch list draws: a write keeps their stored state whatever `granted` says. An API literal (the shared
 * package ships raw TypeScript, so a runtime import would crash `node dist/main.js`), pinned equal to the `editable: false`
 * entries of `GROUP_INTRODUCED` by `users.controller.permissions-write.spec.ts`. COUNTER is an ordinary editable group since
 * W-2229 (nothing derives it from ORDERS, and ORDERS never derives from it).
 */
export const NON_EDITABLE_PERMISSION_GROUPS: readonly OperatorPermissionGroup[] = [
  ...OPERATOR_GRANT_REQUIRED_GROUPS,
];

/** The groups a write may change: every group except the non-editable ones. */
const EDITABLE_GROUPS = ALL_PERMISSION_GROUPS.filter(
  (g) => !NON_EDITABLE_PERMISSION_GROUPS.includes(g),
);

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
    this.requireTenant();
    const row = await this.prisma.forTenant().user.findFirst({
      where: { id: userId, deletedAt: null },
      select: {
        role: true,
        deniedPermissionGroups: true,
        deniedCapabilities: true,
        grantedCapabilities: true,
        permissionsVersion: true,
      },
    });
    if (!row) throw new NotFoundException("User not found");
    this.assertOperator(row.role);
    return this.view(row);
  }

  async write(
    userId: string,
    body: {
      granted: OperatorPermissionGroup[];
      drawn: OperatorPermissionGroup[];
      expectedVersion: number;
      access?: StaffAccess | null;
      mayChangePrices?: boolean | null;
    },
  ): Promise<OperatorPermissionsView> {
    if (body.granted.some((g) => !body.drawn.includes(g))) {
      throw new BadRequestException({
        statusCode: 400,
        code: API_ERROR_CODES.PERMISSIONS_GRANTED_NOT_DRAWN,
        message: "Turn on only the groups shown on the screen.",
      });
    }
    const tenantId = this.requireTenant();
    return this.prisma.tenantTransaction(async (tx) => {
      const target = await tx.user.findFirst({
        where: { id: userId, deletedAt: null },
        select: { role: true },
      });
      if (!target) throw new NotFoundException("User not found");
      this.assertOperator(target.role);
      const before = await lockUserForAudit(tx, tenantId, userId);
      if (before.permissionsVersion !== body.expectedVersion) {
        throw permissionsVersionConflictException(before.permissionsVersion);
      }
      // Only a drawn group the server lists as editable can move; every other group keeps its stored state.
      const denied = ALL_PERMISSION_GROUPS.filter((g) =>
        body.drawn.includes(g) && EDITABLE_GROUPS.includes(g)
          ? !body.granted.includes(g)
          : before.deniedPermissionGroups.includes(g),
      );
      const now = accessOf(before) ?? "EVERYTHING";
      const access = body.access ?? now; // not sent: the stored value stays, whatever it is
      const pricesNow = hasPrices(before);
      const prices = access !== "EVERYTHING" && (body.mayChangePrices ?? pricesNow);
      const same =
        access === now &&
        prices === pricesNow &&
        denied.length === before.deniedPermissionGroups.length &&
        denied.every((g) => before.deniedPermissionGroups.includes(g));
      if (same) return this.view(before);
      const { count } = await tx.user.updateMany({
        where: {
          id: userId,
          role: UserRole.OPERATOR,
          permissionsVersion: body.expectedVersion,
        },
        data: {
          deniedPermissionGroups: denied,
          permissionsVersion: { increment: 1 },
          ...(access === now
            ? {}
            : { deniedCapabilities: withAccess(before.deniedCapabilities, access) }),
          ...(prices === pricesNow
            ? {}
            : { grantedCapabilities: withPrices(before.grantedCapabilities, prices) }),
        },
      });
      if (count !== 1) throw permissionsVersionConflictException(before.permissionsVersion);
      const after = await readUserForAudit(tx, userId);
      await auditUserChanges(tx, {
        tenantId: tenantId,
        userId,
        actor: requestAuditActor(),
        before,
        after,
        events: [USER_EVENTS.permissions],
      });
      return this.view(after);
    });
  }

  /** A platform admin with no business selected has no tenant to scope to: refuse cleanly, never a 500 mid-transaction. */
  private requireTenant(): string {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw new ForbiddenException("Choose a business first.");
    return tenantId;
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
    deniedCapabilities: string[];
    grantedCapabilities: string[];
    permissionsVersion: number;
  }): OperatorPermissionsView {
    return {
      groups: groupsFromDenied(row.deniedPermissionGroups as OperatorPermissionGroup[]),
      version: row.permissionsVersion,
      access: accessOf(row) ?? "EVERYTHING",
      mayChangePrices: hasPrices(row),
      mode: PERMISSIONS_MODE,
      editable: [...EDITABLE_GROUPS],
      locked: [],
      enforcedNow: ENFORCED_NOW,
    };
  }
}
