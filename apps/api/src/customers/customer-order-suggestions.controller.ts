import { Controller, Get, Optional, Param, Query, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiTags } from "@nestjs/swagger";
import { UserRole } from "@prisma/client";
import type { OrderSuggestionsResponse } from "@routeflow/types";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { Roles } from "../auth/decorators/roles.decorator";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { OperatorPermissionsService } from "../auth/permissions/operator-permissions.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { assertInvoiceFirstSaleDoor } from "../orders/invoice-first-sale-gate";
import { CostRead, redactOrderSuggestions } from "../common/cost-fields";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { CustomerOrderSuggestionsService } from "./customer-order-suggestions.service";

import { PermissionBase } from "../auth/permissions/permission.decorators";
/**
 * "Usually buys" + "Order again" for the staff New Order builder. Staff only: OPERATOR admits
 * OPERATOR and TENANT_ADMIN through the RolesGuard hierarchy; a DRIVER or CUSTOMER gets 403.
 * Kept apart from CustomersController so that controller's constructor is untouched.
 */
@PermissionBase("cross-cutting lookup other areas need (spec-operator-permissions §4.3)")
@ApiTags("customers")
@ApiBearerAuth()
@Controller("customers")
@UseGuards(JwtAuthGuard, RolesGuard)
export class CustomerOrderSuggestionsController {
  constructor(
    private readonly suggestions: CustomerOrderSuggestionsService,
    // Both come from @Global modules; absent only in bare unit builds.
    @Optional() private readonly permissions?: OperatorPermissionsService,
    @Optional() private readonly featureConfig?: FeatureConfigService,
  ) {}

  @Get(":customerId/order-suggestions")
  @CostRead(redactOrderSuggestions) // W-2210: the products map's averageCost
  @Roles(UserRole.OPERATOR)
  async getSuggestions(
    @Param("customerId") customerId: string,
    @Query("orderId") orderId?: string,
    @CurrentUser() user?: JwtPayload,
  ): Promise<OrderSuggestionsResponse> {
    // A repeated query key arrives as an array: ignored, never handed to the database.
    const named = typeof orderId === "string" && orderId ? orderId : undefined;
    // Naming a sale is the start of selling it again: the same right as POST /orders/sell.
    if (named) {
      const { permissions, featureConfig } = this;
      await assertInvoiceFirstSaleDoor({ permissions, featureConfig }, user!);
    }
    return this.suggestions.getSuggestions(customerId, named);
  }
}
