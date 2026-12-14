import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  HttpCode,
  Param,
  Post,
  UseGuards,
} from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { Roles } from "../auth/decorators/roles.decorator";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { RequirePermission } from "../auth/permissions/permission.decorators";
import { tenantTodayDay } from "../common/calendar-date";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { PrismaService } from "../prisma/prisma.service";
import { RecordPromiseDto } from "./dto/promise.dto";
import { FollowUpService } from "./follow-up.service";

/** W-1983: record and clear a promise to pay. Same guards as the worklist (FINANCE, staff only). */
@RequirePermission("FINANCE")
@Controller("collections/promises")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.OPERATOR)
export class PromiseController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly followUp: FollowUpService,
  ) {}

  @Post()
  @HttpCode(201)
  async record(@Body() dto: RecordPromiseDto, @CurrentUser() user: JwtPayload) {
    this.requireTenant();
    const today = tenantTodayDay(await tenantTimeZone(this.prisma));
    return this.followUp.recordPromise(user.sub, dto, today);
  }

  @Delete(":invoiceId")
  @HttpCode(200)
  async clear(@Param("invoiceId") invoiceId: string, @CurrentUser() user: JwtPayload) {
    this.requireTenant();
    return this.followUp.clearPromise(user.sub, invoiceId);
  }

  private requireTenant(): void {
    if (!this.prisma.getTenantId()) throw new ForbiddenException("promises need a tenant context");
  }
}
