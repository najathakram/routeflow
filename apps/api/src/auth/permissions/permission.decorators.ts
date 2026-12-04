import { SetMetadata } from "@nestjs/common";
import type { OperatorPermissionGroup } from "@prisma/client";

/** Handler (or class) metadata: the permission groups, ANY of which opens it to an OPERATOR. */
export const PERMISSION_KEY = "requirePermission";
/** Handler (or class) metadata: the permission groups, ALL of which an OPERATOR must hold (B1660, SA Lens ruling 2026-12-04). */
export const PERMISSION_ALL_KEY = "requireAllPermissions";
/** Handler (or class) metadata: reachable by any OPERATOR on purpose (a lookup other areas need), with the reason. */
export const PERMISSION_BASE_KEY = "permissionBase";

/**
 * Operator feature access (spec-operator-permissions §4.1): an OPERATOR reaches the handler only if the admin has
 * not switched off ALL of the named groups (any-of). Method metadata overrides class metadata, like `@Roles`.
 * TENANT_ADMIN, SUPER_ADMIN, DRIVER and CUSTOMER principals are never permission-checked.
 */
export const RequirePermission = (...groups: OperatorPermissionGroup[]) =>
  SetMetadata(PERMISSION_KEY, groups);

/**
 * The all-of sibling of `RequirePermission`: an OPERATOR reaches the handler only if the admin has switched off NONE of the
 * named groups (every group must pass the same per-group check any-of uses). For work that is two jobs at once, such as a
 * credit memo with products (ORDERS: a Return and stock; FINANCE: minted credit). Same precedence, shadow, live and
 * fail-closed handling as `RequirePermission`; nearest metadata wins, and on one target all-of wins over any-of.
 */
export const RequireAllPermissions = (...groups: OperatorPermissionGroup[]) =>
  SetMetadata(PERMISSION_ALL_KEY, groups);

/**
 * Marks a handler reachable by any OPERATOR with NO group, on purpose (a cross-cutting lookup, e.g. the product picker
 * order entry needs). `reason` is a required string literal, so the exception is explained where it is made.
 */
export const PermissionBase = (reason: string) => SetMetadata(PERMISSION_BASE_KEY, reason);
