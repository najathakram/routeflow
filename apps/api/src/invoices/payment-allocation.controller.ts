import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { Roles } from "../auth/decorators/roles.decorator";
import { RequirePermission } from "../auth/permissions/permission.decorators";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { PolicyService } from "../policy/policy.service";
import { readPaymentMethods } from "./payment-method-rules";
import { PaymentPreviewDto } from "./dto/payment-preview.dto";
import { PaymentAllocationService } from "./payment-allocation.service";

/** W-1503 A3: the payment preview, beside POST /invoices/payments/record under the same guards. */
@RequirePermission("FINANCE")
@Controller("invoices")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.OPERATOR)
export class PaymentAllocationController {
  constructor(
    private readonly allocation: PaymentAllocationService,
    private readonly policies: PolicyService,
  ) {}

  /**
   * W-1474 R3: the business's payment methods and default, for the staff payment forms (advisory). W-2957: with a
   * `customerId`, also `lastMethod`, how that customer last paid.
   */
  @Get("payments/methods")
  methods(@CurrentUser() user: JwtPayload, @Query("customerId") customerId?: string) {
    if (!user?.tenantId) {
      throw new ForbiddenException({
        statusCode: 403,
        code: API_ERROR_CODES.TENANT_CONTEXT_REQUIRED,
        message: "Payment methods are per business; no tenant context on this token.",
      });
    }
    // a repeated query key arrives as an array: only one plain id is looked up
    const id = typeof customerId === "string" ? customerId : "";
    return this.methodsFor(user.tenantId, id);
  }

  private async methodsFor(tenantId: string, customerId: string) {
    const methods = await readPaymentMethods(this.policies, tenantId);
    if (!customerId) return methods;
    return { ...methods, lastMethod: await this.allocation.lastMethod(customerId) };
  }

  /** The plan for a payment over the customer's open invoices; writes nothing. */
  @Post("payments/preview")
  @HttpCode(200)
  preview(@Body() dto: PaymentPreviewDto) {
    return this.allocation.preview(dto);
  }
}
