import { Body, Controller, HttpCode, Post, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { Roles } from "../auth/decorators/roles.decorator";
import { RequirePermission } from "../auth/permissions/permission.decorators";
import { PaymentPreviewDto } from "./dto/payment-preview.dto";
import { PaymentAllocationService } from "./payment-allocation.service";

/** W-1503 A3: the payment preview, beside POST /invoices/payments/record under the same guards. */
@RequirePermission("FINANCE")
@Controller("invoices")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.OPERATOR)
export class PaymentAllocationController {
  constructor(private readonly allocation: PaymentAllocationService) {}

  /** The plan for a payment over the customer's open invoices; writes nothing. */
  @Post("payments/preview")
  @HttpCode(200)
  preview(@Body() dto: PaymentPreviewDto) {
    return this.allocation.preview(dto);
  }
}
