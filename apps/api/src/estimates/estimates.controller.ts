import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { Roles } from "../auth/decorators/roles.decorator";
import { PlanFlagGuard } from "../billing/plan-flag.guard";
import { RequirePlanFlag } from "../billing/require-plan-flag.decorator";
import { EstimatesService } from "./estimates.service";
import { CreateEstimateDto, UpdateEstimateDto } from "./dto/create-estimate.dto";
import { ConvertEstimateDto } from "./dto/convert-estimate.dto";
import { SendEstimateDto } from "./dto/send-estimate.dto";
import { EstimateSendEmailService } from "./estimate-send-email";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { optionalIdempotencyKey } from "../orders/counter-sale/required-idempotency-key";
import type { JwtPayload } from "../auth/jwt-payload.interface";

import { RequirePermission } from "../auth/permissions/permission.decorators";
// WP5a (R3b.3, R3b.5): flag.estimates ships dark (PREPIN_DARK_FLAGS in
// plan-flag-policy.ts) — this class-level guard is a courtesy allow until the
// PLAN_FLAG_ENFORCEMENT switch flips on.
@RequirePermission("ORDERS")
@Controller("estimates")
@UseGuards(JwtAuthGuard, RolesGuard, PlanFlagGuard)
@Roles(UserRole.OPERATOR)
@RequirePlanFlag("flag.estimates")
export class EstimatesController {
  constructor(
    private readonly estimatesService: EstimatesService,
    private readonly sendEmail: EstimateSendEmailService,
  ) {}

  @Post() create(
    @Body() dto: CreateEstimateDto,
    @CurrentUser() user: JwtPayload,
    @Headers("idempotency-key") rawKey?: string,
  ) {
    return this.estimatesService.createOnce(dto, user, optionalIdempotencyKey(rawKey));
  }
  @Get() findAll(
    @Query("customerId") cId?: string,
    @Query("status") status?: string,
    @Query("search") search?: string,
    @Query("dateFrom") dateFrom?: string,
    @Query("dateTo") dateTo?: string,
    @Query("page") page?: string,
    @Query("limit") limit?: string,
  ) {
    return this.estimatesService.findAll(
      cId,
      status,
      search,
      dateFrom,
      dateTo,
      page ? +page : 1,
      limit ? +limit : 20,
    );
  }
  @Get(":id") findOne(@Param("id") id: string) {
    return this.estimatesService.findOne(id);
  }
  /** Edit a DRAFT (lines, prices, customer, dates, notes, terms). */
  @Patch(":id") update(
    @Param("id") id: string,
    @Body() dto: UpdateEstimateDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.estimatesService.update(id, dto, user);
  }
  /** A SENT or ACCEPTED estimate back to DRAFT, to revise it. */
  @Post(":id/revert-to-draft") revertToDraft(@Param("id") id: string) {
    return this.estimatesService.revertToDraft(id);
  }
  /** No body: mark as sent. `email: true`: email the PDF, then mark as sent (W-2474). */
  @Post(":id/send") send(
    @Param("id") id: string,
    @Body() dto: SendEstimateDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return dto.email
      ? this.sendEmail.send(
          id,
          { to: dto.to, expectedUpdatedAt: dto.expectedUpdatedAt as string },
          user,
        )
      : this.estimatesService.send(id);
  }
  @Post(":id/accept") accept(@Param("id") id: string) {
    return this.estimatesService.accept(id);
  }
  @Post(":id/decline") decline(@Param("id") id: string) {
    return this.estimatesService.decline(id);
  }
  @Post(":id/convert-to-invoice") convertToInvoice(
    @Param("id") id: string,
    @Body() dto: ConvertEstimateDto,
    @CurrentUser() user: JwtPayload,
    @Headers("idempotency-key") rawKey?: string,
  ) {
    return this.estimatesService.convertOnce(id, user, dto, optionalIdempotencyKey(rawKey));
  }
  @Post(":id/convert") convert(
    @Param("id") id: string,
    @Body() dto: ConvertEstimateDto,
    @CurrentUser() user: JwtPayload,
    @Headers("idempotency-key") rawKey?: string,
  ) {
    return this.estimatesService.convertOnce(id, user, dto, optionalIdempotencyKey(rawKey));
  }

  @Post(":id/void") void(@Param("id") id: string) {
    return this.estimatesService.voidEstimate(id);
  }
}
