import { Body, Controller, Get, Put, UseGuards } from "@nestjs/common";
import type { SurfaceLayoutGetResponse, SurfaceLayoutRowView } from "@routeflow/types";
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
 * sidebar writer). Every role is declared on purpose: RolesGuard fails closed on a route with no @Roles (a bare 403 for
 * everyone), and the coded refusals (LAYOUT_ROLE_NOT_ALLOWED, LAYOUT_NO_TENANT) are the store's rules, so a driver, a
 * buyer or a platform admin must get past the guard to hear them. The save rule itself stays in assertMayWriteOwnLayout.
 */
@Controller("layouts")
@UseGuards(JwtAuthGuard, RolesGuard)
@PermissionBase("a layout is the signed-in person's own, not an operator feature group (W-1497)")
@Roles(
  UserRole.OPERATOR,
  UserRole.TENANT_ADMIN,
  UserRole.DRIVER,
  UserRole.CUSTOMER,
  UserRole.SUPER_ADMIN,
)
export class LayoutsController {
  constructor(
    private readonly store: SurfaceLayoutStore,
    private readonly prisma: PrismaService,
  ) {}

  @Get("dashboard")
  async getDashboard(@CurrentUser() user: JwtPayload): Promise<SurfaceLayoutGetResponse> {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw layoutNoTenant();
    return this.store.readDashboard({ tenantId, userId: user.sub, role: user.role });
  }

  /** Body `{ doc, expectedVersion }`; `doc: null` resets. Under impersonation this is the impersonated person's row. */
  @Put("dashboard/me")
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
}
