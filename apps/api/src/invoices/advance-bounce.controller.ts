import { Controller, Get, Param, Post, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { Roles } from "../auth/decorators/roles.decorator";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { RequirePermission } from "../auth/permissions/permission.decorators";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { PrismaService } from "../prisma/prisma.service";
import { getAdvanceBounceImpact, runAdvanceBounce } from "./check-bounce";
import { InvoicesService } from "./invoices.service";
import { keptCreditDeps } from "./kept-credit-paid-out";

/**
 * W-1649: mark a check kept whole as credit (an advance with no source payment) bounced. It lives in InvoicesModule
 * because the undo voids each use through `InvoicesService.voidPaymentInTx`; CustomersModule does not import it.
 */
@Controller("customers")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.OPERATOR)
export class AdvanceBounceController {
  constructor(
    private readonly invoicesService: InvoicesService,
    private readonly prisma: PrismaService,
  ) {}

  /** What marking this check bounced would reopen (read-only). */
  @RequirePermission("FINANCE")
  @Get(":id/advance-payments/:apId/bounce-impact")
  impact(@Param("id") id: string, @Param("apId") apId: string) {
    return getAdvanceBounceImpact(this.prisma, id, apId);
  }

  @RequirePermission("FINANCE")
  @Post(":id/advance-payments/:apId/bounce")
  async bounce(
    @Param("id") id: string,
    @Param("apId") apId: string,
    @CurrentUser() user: JwtPayload,
  ) {
    const deps = keptCreditDeps(this.invoicesService.paymentDeps());
    return runAdvanceBounce(this.prisma, deps, {
      customerId: id,
      advanceId: apId,
      by: user,
      tz: await tenantTimeZone(this.prisma),
    });
  }
}
