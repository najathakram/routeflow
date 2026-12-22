import { Controller, Get, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { Roles } from "../auth/decorators/roles.decorator";
import { PrismaService } from "../prisma/prisma.service";
import { readLoweredAfterPayment } from "./lowered-after-payment";

/** W-2590: admin only. Registered before InvoicesController, whose `GET :id` would take the word as an id. */
@Controller("invoices")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.TENANT_ADMIN)
export class LoweredAfterPaymentController {
  constructor(private readonly prisma: PrismaService) {}

  @Get("lowered-after-payment")
  read() {
    return readLoweredAfterPayment(this.prisma);
  }
}
