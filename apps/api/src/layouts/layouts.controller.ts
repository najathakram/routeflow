import { Body, Controller, Get, Put, UseGuards } from "@nestjs/common";
import type { SurfaceLayoutGetResponse, SurfaceLayoutRowView } from "@routeflow/types";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { PrismaService } from "../prisma/prisma.service";
import { SaveSurfaceLayoutDto } from "./dto/save-surface-layout.dto";
import { SurfaceLayoutStore } from "./surface-layout-store";

/** W-1497 PR-A, red stub (the build commit fills the bodies). */
@Controller("layouts")
@UseGuards(JwtAuthGuard, RolesGuard)
export class LayoutsController {
  constructor(
    private readonly store: SurfaceLayoutStore,
    private readonly prisma: PrismaService,
  ) {}

  @Get("dashboard")
  getDashboard(@CurrentUser() _user: JwtPayload): Promise<SurfaceLayoutGetResponse> {
    void this.store;
    void this.prisma;
    return Promise.reject(new Error("W-1497 PR-A: not built yet"));
  }

  @Put("dashboard/me")
  saveDashboardMe(
    @Body() _dto: SaveSurfaceLayoutDto,
    @CurrentUser() _user: JwtPayload,
  ): Promise<SurfaceLayoutRowView> {
    return Promise.reject(new Error("W-1497 PR-A: not built yet"));
  }
}
