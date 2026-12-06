import { Body, Controller, Param, Post, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { CurrentUser } from "../../auth/decorators/current-user.decorator";
import { Roles } from "../../auth/decorators/roles.decorator";
import { JwtAuthGuard } from "../../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../../auth/guards/roles.guard";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { RequirePermission } from "../../auth/permissions/permission.decorators";
import { VoidSaleDto } from "../dto/void-sale.dto";
import { InvoiceSaleVoider } from "./void-sale";

/**
 * IF-1S.5: POST /invoices/:id/void-sale. The class decorators are InvoicesController's own (the plain void's gate:
 * FINANCE, OPERATOR); it lives with OrdersModule because the cancel it runs is OrdersService's (no module cycle).
 */
@RequirePermission("FINANCE")
@Controller("invoices")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.OPERATOR)
export class InvoiceVoidSaleController {
  constructor(private readonly voider: InvoiceSaleVoider) {}

  @Post(":id/void-sale")
  voidSale(@Param("id") id: string, @Body() dto: VoidSaleDto, @CurrentUser() user: JwtPayload) {
    return this.voider.voidSale(id, dto, user);
  }
}
