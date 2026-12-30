import { Controller, Get, Query, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { Transform } from "class-transformer";
import { ArrayMaxSize, IsOptional, IsString } from "class-validator";
import { Roles } from "../auth/decorators/roles.decorator";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { RequirePermission } from "../auth/permissions/permission.decorators";
import { PrismaService } from "../prisma/prisma.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { soldByInvoice } from "./invoice-list-sold";

export class InvoiceSoldDto {
  /** The invoices on the page, with commas between. */
  @Transform(({ value }) => String(value ?? "").split(","))
  @IsString({ each: true })
  @ArrayMaxSize(100)
  ids!: string[];
  /** The list's product search: the products it was for come first. */
  @IsOptional() @IsString() search?: string;
}

/** W-3656: "What was sold" of the invoices on a list page, apart from the list so the list never waits. Staff only. */
@RequirePermission("FINANCE")
@Controller("invoices")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.OPERATOR)
export class InvoiceSoldController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly systemConfig: SystemConfigService,
  ) {}

  @Get("sold")
  sold(@Query() { ids, search }: InvoiceSoldDto) {
    return soldByInvoice(this.prisma, this.systemConfig, ids, search);
  }
}
