import { Body, Controller, Get, Param, Patch, Post, Query, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { Roles } from "../auth/decorators/roles.decorator";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { ProductFamiliesService } from "./product-families.service";
import { ProductFamilyLinksService } from "./product-family-links.service";
import { ProductCategoryPressService } from "./product-category-press.service";
import { BulkSetCategoryDto, UndoSetCategoryDto } from "./dto/bulk-set-category.dto";
import { BulkAssignParentDto, UndoFamilyLinkDto } from "./dto/bulk-assign-parent.dto";
import { CreateFamilyDto, UpdateFamilyVariantsDto } from "./dto/family.dto";

import { RequirePermission, PermissionBase } from "../auth/permissions/permission.decorators";
/**
 * WS8 families API. Registered BEFORE ProductsController (products.module.ts; pinned in products-route-order.spec) so
 * `GET /products/sku-available` is never captured by `GET /products/:id`.
 */
@RequirePermission("CATALOG")
@Controller("products")
@UseGuards(JwtAuthGuard, RolesGuard)
export class ProductFamiliesController {
  constructor(
    private readonly families: ProductFamiliesService,
    private readonly links: ProductFamilyLinksService,
    private readonly categories: ProductCategoryPressService,
  ) {}

  @PermissionBase("cross-cutting lookup other areas need (spec-operator-permissions §4.3)")
  @Get("sku-available")
  @Roles(UserRole.OPERATOR)
  skuAvailable(@Query("code") code: string, @Query("excludeProductId") excludeProductId?: string) {
    return this.families.skuAvailable(code, excludeProductId);
  }

  @Post("families")
  @Roles(UserRole.OPERATOR)
  create(@Body() dto: CreateFamilyDto, @CurrentUser() user: JwtPayload) {
    return this.families.createFamily(dto, user.sub ?? null);
  }

  @Post("bulk-assign-parent")
  @Roles(UserRole.OPERATOR)
  bulkAssignParent(@Body() dto: BulkAssignParentDto, @CurrentUser() user: JwtPayload) {
    return this.links.link(dto, { actorId: user.sub, actorName: user.username ?? null });
  }

  @Post("family-links/undo")
  @Roles(UserRole.OPERATOR)
  undoLink(@Body() dto: UndoFamilyLinkDto, @CurrentUser() user: JwtPayload) {
    return this.links.undo(dto, { actorId: user.sub, actorName: user.username ?? null });
  }

  @Get("family-links/last")
  @Roles(UserRole.OPERATOR)
  lastLink() {
    return this.links.last();
  }

  /** W-4027: one category for many products, with the same right as PATCH /products/:id. */
  @Post("bulk-category")
  @Roles(UserRole.OPERATOR)
  setCategory(@Body() dto: BulkSetCategoryDto, @CurrentUser() user: JwtPayload) {
    return this.categories.set(dto, user);
  }

  @Post("bulk-category/undo")
  @Roles(UserRole.OPERATOR)
  undoCategory(@Body() dto: UndoSetCategoryDto, @CurrentUser() user: JwtPayload) {
    return this.categories.undo(dto.pressId, user);
  }

  @Patch(":id/variants")
  @Roles(UserRole.OPERATOR)
  variants(
    @Param("id") id: string,
    @Body() dto: UpdateFamilyVariantsDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.families.updateVariants(id, dto, user.sub ?? null, {
      impersonatedBy: user.impersonatedBy ?? null,
    });
  }
}
