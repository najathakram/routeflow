import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";
import { UserRole } from "@prisma/client";
import type { MatchApplyResult, MatchPreview, MatchRow } from "@routeflow/types/api/payment-review";
import { auditActorOf } from "../audit/request-actor";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { recorderOf } from "../invoices/payment-row-writer";
import { MatchApplyDto, MatchPreviewDto } from "./payment-match.dto";
import { PaymentMatchService } from "./payment-match";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { Roles } from "../auth/decorators/roles.decorator";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { RequirePermission } from "../auth/permissions/permission.decorators";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { isPaymentReviewCategory } from "../invoices/payment-review-categories";
import { PrismaService } from "../prisma/prisma.service";
import {
  PaymentReviewFlagDto,
  PaymentReviewListDto,
  PaymentReviewMarkDto,
} from "./payment-review.dto";
import { readPaymentReview, type PaymentReviewPage } from "./payment-review-reader";
import {
  clearPaymentFlag,
  flagPayment,
  keepReviewTargets,
  restoreReviewTargets,
} from "./payment-review-writer";

/**
 * W-1491 PR-1: the payment review list. One GET over `readPaymentReview`, one category per call. Same gate as the
 * payments routes (FINANCE, staff only). No addon or plan flag. The request's tenant context is passed to the reader,
 * never null. W-1491 P2: four POSTs over `payment-review-writer.ts` (Keep, Bring back, Flag payment, Clear flag); each
 * names its role and FINANCE itself (L-438) and none changes any money.
 */
@RequirePermission("FINANCE")
@Controller("payment-review")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.OPERATOR)
export class PaymentReviewController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly match: PaymentMatchService,
  ) {}

  /** W-1491 P3 (D9): the plan for the selected advances, per customer. Reads only. */
  @Post("match/preview")
  matchPreview(@Body() dto: MatchPreviewDto): Promise<MatchPreview> {
    return this.match.preview(dto.advanceIds);
  }

  /** W-1491 P3 (D10): each row through the customer-apply door with its seen balance; a per-row result. */
  @Post("match/apply")
  matchApply(
    @Body() dto: MatchApplyDto,
    @CurrentUser() user: JwtPayload,
  ): Promise<MatchApplyResult> {
    return this.match.apply(dto.rows as MatchRow[], recorderOf(user, "STAFF"));
  }

  @Get()
  async list(@Query() query: PaymentReviewListDto): Promise<PaymentReviewPage> {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw new ForbiddenException("the payment review needs a tenant context");
    if (!isPaymentReviewCategory(query.category))
      throw new BadRequestException("unknown payment review category");
    return readPaymentReview(
      { db: this.prisma, tenantContext: { getOrNull: () => this.prisma.getTenantId() ?? null } },
      tenantId,
      query.category,
      {
        timeZone: await tenantTimeZone(this.prisma),
        limit: query.limit,
        offset: query.offset,
        customerId: query.customerId,
        imported: query.imported,
        checked: query.checked,
      },
    );
  }

  /** The write context every route uses; the tenant time zone is what a duplicate group's paid day is read in. */
  private async markCtx(user: JwtPayload) {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw new ForbiddenException("the payment review needs a tenant context");
    const timeZone = await tenantTimeZone(this.prisma);
    return { tenantId, userId: user.sub, actor: auditActorOf(user), timeZone };
  }

  /** "Checked, keep it", "Keep as credit" and "Not a duplicate". A second Keep on a row is counted as `already`. */
  @Post("keep")
  @Roles(UserRole.OPERATOR)
  @RequirePermission("FINANCE")
  async keep(@Body() dto: PaymentReviewMarkDto, @CurrentUser() user: JwtPayload) {
    return keepReviewTargets({ db: this.prisma }, await this.markCtx(user), dto);
  }

  /** "Bring back": removes the mark. */
  @Post("restore")
  @Roles(UserRole.OPERATOR)
  @RequirePermission("FINANCE")
  async restore(@Body() dto: PaymentReviewMarkDto, @CurrentUser() user: JwtPayload) {
    return restoreReviewTargets({ db: this.prisma }, await this.markCtx(user), dto);
  }

  /** "Flag payment": a note is required. */
  @Post("flag")
  @Roles(UserRole.OPERATOR)
  @RequirePermission("FINANCE")
  async flag(@Body() dto: PaymentReviewFlagDto, @CurrentUser() user: JwtPayload) {
    return flagPayment({ db: this.prisma }, await this.markCtx(user), dto);
  }

  /** "Clear flag". */
  @Post("clear-flag")
  @Roles(UserRole.OPERATOR)
  @RequirePermission("FINANCE")
  async clearFlag(@Body() dto: PaymentReviewFlagDto, @CurrentUser() user: JwtPayload) {
    return clearPaymentFlag({ db: this.prisma }, await this.markCtx(user), dto);
  }
}
