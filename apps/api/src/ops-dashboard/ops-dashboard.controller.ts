import { Controller, Get, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import type {
  DueTodayFigure,
  OpenPurchaseOrdersFigure,
  RouteFillRateFigure,
  StockValueFigure,
} from "@routeflow/types";
import { mayReadCostRows } from "../audit/audit.controller";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { Roles } from "../auth/decorators/roles.decorator";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { permissionDeniedException } from "../auth/permissions/permission-errors";
import { RequirePermission } from "../auth/permissions/permission.decorators";
import { InventoryService } from "../inventory/inventory.service";
import { readOpenPurchaseOrders } from "../inventory/open-purchase-orders";
import { readDueToday } from "../orders/due-today";
import { readRouteFillRate } from "../orders/route-fill-rate";
import { PrismaService } from "../prisma/prisma.service";
import { tenantTimeZone } from "../common/tenant-time-zone";

/** W-1980: the dashboard's Operations figures. One GET per figure, each with its own pinned permission word. */
@Controller("ops-dashboard")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.OPERATOR)
export class OpsDashboardController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inventory: InventoryService,
  ) {}

  @Get("open-purchase-orders")
  @RequirePermission("CATALOG")
  async openPurchaseOrders(): Promise<OpenPurchaseOrdersFigure> {
    return readOpenPurchaseOrders(this.prisma.forTenant(), await tenantTimeZone(this.prisma));
  }

  /** Cost: refused unless the caller may see cost rows, whatever the permission guard's mode (it is shadow-only). */
  @Get("stock-value")
  @RequirePermission("PRICING")
  async stockValue(@CurrentUser() user: JwtPayload): Promise<StockValueFigure> {
    if (!(await mayReadCostRows(this.prisma, user))) throw permissionDeniedException(["PRICING"]);
    const { totalValue, missingCostCount, productCount } = await this.inventory.getValuation();
    return { totalValue, missingCostCount, productCount };
  }

  @Get("route-fill-rate")
  @RequirePermission("ORDERS")
  async routeFillRate(): Promise<RouteFillRateFigure> {
    return readRouteFillRate(this.prisma.forTenant(), await tenantTimeZone(this.prisma));
  }

  @Get("due-today")
  @RequirePermission("ORDERS")
  async dueToday(): Promise<DueTodayFigure> {
    return readDueToday(this.prisma.forTenant(), await tenantTimeZone(this.prisma));
  }
}
