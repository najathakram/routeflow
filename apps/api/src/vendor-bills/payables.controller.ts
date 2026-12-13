import { Controller, ForbiddenException, Get, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import type { ApAgingReport } from "@routeflow/types";
import { Roles } from "../auth/decorators/roles.decorator";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { RequirePermission } from "../auth/permissions/permission.decorators";
import { PlanFlagGuard } from "../billing/plan-flag.guard";
import { RequirePlanFlag } from "../billing/require-plan-flag.decorator";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { PrismaService } from "../prisma/prisma.service";
import { readPayables } from "./payables-reader";

/** W-2005: what the business owes its suppliers, aged. READ ONLY, one GET over `readPayables`. */
@Controller("bookkeeping")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.OPERATOR)
export class PayablesController {
  constructor(private readonly prisma: PrismaService) {}

  // Supplier money opens with Finance or Pricing (SA-726c), not Reports like its neighbours.
  @RequirePermission("FINANCE", "PRICING")
  @Get("reports/ap-aging")
  @UseGuards(PlanFlagGuard)
  @RequirePlanFlag("flag.reports")
  async getApAging(): Promise<ApAgingReport> {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw new ForbiddenException("the A/P aging report needs a tenant context");
    return readPayables(this.prisma, {
      tenantId,
      now: new Date(),
      zone: await tenantTimeZone(this.prisma),
      tenantContext: { getOrNull: () => this.prisma.getTenantId() ?? null },
    });
  }
}
