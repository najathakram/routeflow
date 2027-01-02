import { Body, Controller, HttpCode, Post, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { Roles } from "../auth/decorators/roles.decorator";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { RequirePermission } from "../auth/permissions/permission.decorators";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { BulkSetCategoryDto, UndoSetCategoryDto } from "./dto/bulk-set-category.dto";
import { ProductCategoryPressService } from "./product-category-press.service";

/** W-4027: one category for many products, and its Undo. The same right as `PATCH /products/:id`. */
@RequirePermission("CATALOG")
@Controller("products/bulk-category")
@UseGuards(JwtAuthGuard, RolesGuard)
export class ProductCategoryPressController {
  constructor(private readonly service: ProductCategoryPressService) {}

  @Post()
  @HttpCode(200)
  @Roles(UserRole.OPERATOR)
  set(@Body() dto: BulkSetCategoryDto, @CurrentUser() user: JwtPayload) {
    return this.service.set(dto, user);
  }

  @Post("undo")
  @HttpCode(200)
  @Roles(UserRole.OPERATOR)
  undo(@Body() dto: UndoSetCategoryDto, @CurrentUser() user: JwtPayload) {
    return this.service.undo(dto.pressId, user);
  }
}
