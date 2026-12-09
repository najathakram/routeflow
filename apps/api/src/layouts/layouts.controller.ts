import { Body, Controller, Get, Param, Put, UseGuards } from "@nestjs/common";
import type {
  SurfaceLayoutGetResponse,
  SurfaceLayoutRoleResponse,
  SurfaceLayoutRowView,
} from "@routeflow/types";
import { UserRole } from "@prisma/client";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { PermissionBase } from "../auth/permissions/permission.decorators";
import { Roles } from "../auth/decorators/roles.decorator";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { PrismaService } from "../prisma/prisma.service";
import { SaveSurfaceLayoutDto } from "./dto/save-surface-layout.dto";
import {
  assertMayWriteOwnLayout,
  layoutNoTenant,
  SurfaceLayoutStore,
} from "./surface-layout-store";

/**
 * W-1497 PR-A. Any signed-in role in a business may READ its layout (a driver or buyer gets the built-in default); only an
 * operator or a business admin may SAVE their own, and a platform admin with no business is refused (A5, same rule as the
 * sidebar writer). RolesGuard fails closed on a route with no @Roles (a bare 403 for everyone), so each route names its
 * roles: GET every role (a driver or buyer gets the default); PUT /me only OPERATOR, TENANT_ADMIN and SUPER_ADMIN. A
 * driver or buyer PUT is refused by the guard's plain 403 (no one has a dashboard editor for them); SUPER_ADMIN passes so
 * the store's coded LAYOUT_NO_TENANT / LAYOUT_ROLE_NOT_ALLOWED reaches a platform admin. The save rule stays in
 * assertMayWriteOwnLayout. W-1497 PR-D: a role's default is read and written by TENANT_ADMIN, and by SUPER_ADMIN as support
 * (owner Q2: audited); the store checks the role id belongs to this business (404 otherwise).
 */
@Controller("layouts")
@UseGuards(JwtAuthGuard, RolesGuard)
@PermissionBase("a layout is the signed-in person's own, not an operator feature group (W-1497)")
export class LayoutsController {
  constructor(
    private readonly store: SurfaceLayoutStore,
    private readonly prisma: PrismaService,
  ) {}

  @Get("dashboard")
  @Roles(
    UserRole.OPERATOR,
    UserRole.TENANT_ADMIN,
    UserRole.DRIVER,
    UserRole.CUSTOMER,
    UserRole.SUPER_ADMIN,
  )
  async getDashboard(@CurrentUser() user: JwtPayload): Promise<SurfaceLayoutGetResponse> {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw layoutNoTenant();
    return this.store.readDashboard({ tenantId, userId: user.sub, role: user.role });
  }

  /** Body `{ doc, expectedVersion }`; `doc: null` resets. Under impersonation this is the impersonated person's row. */
  @Put("dashboard/me")
  @Roles(UserRole.OPERATOR, UserRole.TENANT_ADMIN, UserRole.SUPER_ADMIN)
  async saveDashboardMe(
    @Body() dto: SaveSurfaceLayoutDto,
    @CurrentUser() user: JwtPayload,
  ): Promise<SurfaceLayoutRowView> {
    const tenantId = assertMayWriteOwnLayout(this.prisma.getTenantId(), user.role);
    return this.store.saveOwnDashboard(
      { tenantId, userId: user.sub, role: user.role, impersonatedBy: user.impersonatedBy ?? null },
      dto,
    );
  }

  /** A role's saved default and how many of its people keep their own layout. */
  @Get("dashboard/roles/:roleScopeId")
  @Roles(UserRole.TENANT_ADMIN, UserRole.SUPER_ADMIN)
  async getRoleDefault(
    @Param("roleScopeId") roleScopeId: string,
    @CurrentUser() _user: JwtPayload,
  ): Promise<SurfaceLayoutRoleResponse> {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw layoutNoTenant();
    return this.store.readRoleDashboard(tenantId, roleScopeId);
  }

  /** Same body as /me; `doc: null` resets the role's default. */
  @Put("dashboard/roles/:roleScopeId")
  @Roles(UserRole.TENANT_ADMIN, UserRole.SUPER_ADMIN)
  async saveRoleDefault(
    @Param("roleScopeId") roleScopeId: string,
    @Body() dto: SaveSurfaceLayoutDto,
    @CurrentUser() user: JwtPayload,
  ): Promise<SurfaceLayoutRowView> {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw layoutNoTenant();
    return this.store.saveRoleDashboard(
      { tenantId, userId: user.sub, role: user.role, impersonatedBy: user.impersonatedBy ?? null },
      roleScopeId,
      dto,
    );
  }
}
