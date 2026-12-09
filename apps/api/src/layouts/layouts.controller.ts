import { Body, Controller, Get, Put, UseGuards } from "@nestjs/common";
import type { SurfaceLayoutGetResponse, SurfaceLayoutRowView } from "@routeflow/types";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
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
 * sidebar writer). No @Roles on purpose: the coded refusals are the store's rules, not the roles guard's generic 403.
 */
@Controller("layouts")
@UseGuards(JwtAuthGuard, RolesGuard)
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
