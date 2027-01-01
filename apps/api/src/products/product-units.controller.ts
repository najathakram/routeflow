import { Body, Controller, Delete, Get, Param, Patch, Post, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { Roles } from "../auth/decorators/roles.decorator";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { PlanFlagGuard } from "../billing/plan-flag.guard";
import { RequirePlanFlag } from "../billing/require-plan-flag.decorator";
import { ProductUnitsService } from "./product-units.service";
import { CreateProductUnitDto, UpdateProductUnitDto } from "./dto/product-unit.dto";

import { RequirePermission, PermissionBase } from "../auth/permissions/permission.decorators";
/**
 * Multi-level units (units_v1). The whole surface is plan-flag gated: a tenant without
 * `flag.units_v1` gets the structured PLAN_GATE 403, and no product ever grows a level.
 */
@RequirePermission("CATALOG")
@Controller("products/:productId/units")
@UseGuards(JwtAuthGuard, RolesGuard, PlanFlagGuard)
@RequirePlanFlag("flag.units_v1")
export class ProductUnitsController {
  constructor(private readonly units: ProductUnitsService) {}

  @PermissionBase("cross-cutting lookup other areas need (spec-operator-permissions §4.3)")
  @Get()
  @Roles(UserRole.OPERATOR, UserRole.DRIVER)
  list(@Param("productId") productId: string) {
    return this.units.list(productId);
  }

  @Post()
  @Roles(UserRole.OPERATOR)
  create(
    @Param("productId") productId: string,
    @Body() dto: CreateProductUnitDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.units.create(productId, dto, user.sub, user);
  }

  @Patch(":unitId")
  @Roles(UserRole.OPERATOR)
  update(
    @Param("productId") productId: string,
    @Param("unitId") unitId: string,
    @Body() dto: UpdateProductUnitDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.units.update(productId, unitId, dto, user.sub, user);
  }

  @Delete(":unitId")
  @Roles(UserRole.OPERATOR)
  remove(
    @Param("productId") productId: string,
    @Param("unitId") unitId: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.units.remove(productId, unitId, user);
  }
}
