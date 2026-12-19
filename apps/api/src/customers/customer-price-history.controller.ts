import { Controller, Get, Param, ParseUUIDPipe, Query, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { UserRole } from "@prisma/client";
import type { PriceHistoryResponse, PriceSummaryResponse } from "@routeflow/types";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { Roles } from "../auth/decorators/roles.decorator";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { operatorDeniedGroups } from "../auth/permissions/operator-denied-groups";
import { costVisibleFor } from "../common/cost-read-viewer";
import { PrismaService } from "../prisma/prisma.service";
import { CustomerPriceHistoryService } from "./customer-price-history.service";

import { PermissionBase } from "../auth/permissions/permission.decorators";
/**
 * Step 2A — one customer's price history for one product (order-entry popover). Staff only:
 * OPERATOR admits OPERATOR and TENANT_ADMIN through the RolesGuard hierarchy; a DRIVER or CUSTOMER
 * gets 403. Kept apart from CustomersController so that controller's constructor is untouched.
 */
@PermissionBase("cross-cutting lookup other areas need (spec-operator-permissions §4.3)")
@ApiTags("customers")
@ApiBearerAuth()
@Controller("customers")
@UseGuards(JwtAuthGuard, RolesGuard)
export class CustomerPriceHistoryController {
  constructor(
    private readonly history: CustomerPriceHistoryService,
    private readonly prisma: PrismaService,
  ) {}

  @Get(":customerId/products/:productId/price-history")
  @Roles(UserRole.OPERATOR)
  async getPriceHistory(
    @Param("customerId") customerId: string,
    @Param("productId") productId: string,
    @Query("limit") limit: string | undefined,
    @Query("compare") compare: string | undefined,
    @CurrentUser() user: JwtPayload,
    /** The order being edited: its own lines and invoices are not "history" (hunt2 F6). A UUID or
     *  absent; anything else (a repeated param arrives as an array) is a 400, never a 500. */
    @Query("excludeOrderId", new ParseUUIDPipe({ optional: true })) excludeOrderId?: string,
    /** W-1870: the invoice being edited; the server resolves it to its own id and its order. An unknown or other-tenant id changes nothing. */
    @Query("excludeInvoiceId", new ParseUUIDPipe({ optional: true })) excludeInvoiceId?: string,
  ): Promise<PriceHistoryResponse> {
    return this.history.getHistory(customerId, productId, {
      limit,
      compare,
      role: user.role,
      costVisible: await costVisibleFor(this.prisma, user), // W-2210: the one cost rule (PRICING denial, fail closed)
      excludeOrderId,
      excludeInvoiceId,
      // W-1058 H-2.10: only the compare read uses the denials (they set its floor), so only it pays for the read; the
      // service treats an OPERATOR with none passed in as denied (fails closed).
      deniedGroups: compare === "all" ? await operatorDeniedGroups(this.prisma, user) : undefined,
    });
  }

  /** v1.1: last 3 invoiced prices + low/high per product (max 50), one query pass. */
  @Get(":customerId/price-summary")
  @ApiOperation({
    summary: "Last 3 invoiced prices and low/high for up to 50 products",
    description:
      "Scans the customer's newest 500 issued invoices that contain at least one of the requested products, not 500 per product, so a rarely-sold product can be hidden behind frequent ones (a per-product cap is a later change). Each request of up to 50 ids scans separately: a caller that splits a longer list into several requests gets one independent 500-invoice scan per request. When excludeOrderId is given, that order's own invoices are left out of the scan; excludeInvoiceId leaves out that invoice and its order. Each last3 row carries its own unit and pack size (unitsPerBox).",
  })
  @Roles(UserRole.OPERATOR)
  getPriceSummary(
    @Param("customerId") customerId: string,
    @Query("productIds") productIds: string | undefined,
    @CurrentUser() user: JwtPayload,
    /** The order being edited, as on the history endpoint: its own invoices are not "history"
     *  (hunt2 F6). A UUID or absent; anything else is a 400, never a 500. */
    @Query("excludeOrderId", new ParseUUIDPipe({ optional: true })) excludeOrderId?: string,
    @Query("excludeInvoiceId", new ParseUUIDPipe({ optional: true })) excludeInvoiceId?: string,
  ): Promise<PriceSummaryResponse> {
    return this.history.getPriceSummary(customerId, productIds, {
      role: user.role,
      excludeOrderId,
      excludeInvoiceId,
    });
  }
}
