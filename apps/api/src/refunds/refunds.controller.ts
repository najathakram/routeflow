import {
  Body,
  Controller,
  ForbiddenException,
  Headers,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { Roles } from "../auth/decorators/roles.decorator";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { operatorDeniedGroups } from "../auth/permissions/operator-denied-groups";
import { RequirePermission } from "../auth/permissions/permission.decorators";
import { staffMay } from "../auth/permissions/staff-capabilities";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { PrismaService } from "../prisma/prisma.service";
import { PayOutRefundDto } from "./dto/pay-out-refund.dto";
import { RefundsService } from "./refunds.service";

/**
 * SA-1552 PR3a (owner 12-14, Q1): a holder of REFUND_MONEY pays a customer's credit out at once, no approval step; every
 * admin is told. The tenant is the signed-in user's (a raw platform token has none and holds no capability: support acts
 * through impersonation, as for a line price). Buyer and customer users hold no staff capability, so they never get in.
 */
@RequirePermission("FINANCE")
@Controller("refunds")
@UseGuards(JwtAuthGuard, RolesGuard)
export class RefundsController {
  constructor(
    private readonly refunds: RefundsService,
    private readonly prisma: PrismaService,
  ) {}

  private async tenantOf(user: JwtPayload, refusal: string): Promise<string> {
    const denied = await operatorDeniedGroups(this.prisma, user);
    if (!user.tenantId || !staffMay(user.role, "REFUND_MONEY", denied))
      throw new ForbiddenException({
        code: API_ERROR_CODES.REFUND_NOT_PERMITTED,
        message: refusal,
      });
    return user.tenantId;
  }

  @Post()
  @Roles(UserRole.OPERATOR)
  async payOut(
    @CurrentUser() user: JwtPayload,
    @Body() dto: PayOutRefundDto,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
  ) {
    return this.refunds.payOut(
      user,
      await this.tenantOf(user, "You can't pay out a customer's credit."),
      dto,
      idempotencyKey ?? "",
    );
  }

  @Post(":id/cancel")
  @Roles(UserRole.OPERATOR)
  async cancel(@CurrentUser() user: JwtPayload, @Param("id", ParseUUIDPipe) id: string) {
    return this.refunds.cancel(
      user,
      await this.tenantOf(user, "You can't cancel this refund."),
      id,
    );
  }
}
