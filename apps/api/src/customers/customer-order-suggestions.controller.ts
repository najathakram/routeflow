import { Controller, Get, Param, Query, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiTags } from "@nestjs/swagger";
import { UserRole } from "@prisma/client";
import type { OrderSuggestionsResponse } from "@routeflow/types";
import { Roles } from "../auth/decorators/roles.decorator";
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
  constructor(private readonly suggestions: CustomerOrderSuggestionsService) {}

  @Get(":customerId/order-suggestions")
  @CostRead(redactOrderSuggestions) // W-2210: the products map's averageCost
  @Roles(UserRole.OPERATOR)
  getSuggestions(
    @Param("customerId") customerId: string,
    @Query("orderId") orderId?: string,
  ): Promise<OrderSuggestionsResponse> {
    // A repeated query key arrives as an array: ignored, never handed to the database.
    return this.suggestions.getSuggestions(
      customerId,
      typeof orderId === "string" && orderId ? orderId : undefined,
    );
  }
}
