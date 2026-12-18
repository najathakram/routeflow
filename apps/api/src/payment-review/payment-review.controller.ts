import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Get,
  Query,
  UseGuards,
} from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { Roles } from "../auth/decorators/roles.decorator";
import { RequirePermission } from "../auth/permissions/permission.decorators";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { isPaymentReviewCategory } from "../invoices/payment-review-categories";
import { PrismaService } from "../prisma/prisma.service";
import { PaymentReviewListDto } from "./payment-review.dto";
import { readPaymentReview, type PaymentReviewPage } from "./payment-review-reader";

/**
 * W-1491 PR-1: the payment review list, READ ONLY. One GET over `readPaymentReview`, one category per call. Same gate
 * as the payments routes (FINANCE, staff only). No addon or plan flag. The request's tenant context is passed to the
 * reader, never null.
 */
@RequirePermission("FINANCE")
@Controller("payment-review")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.OPERATOR)
export class PaymentReviewController {
  constructor(private readonly prisma: PrismaService) {}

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
      },
    );
  }
}
