import { Body, Controller, Get, HttpCode, HttpStatus, Post, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { IsBoolean, IsIn, IsOptional, IsString, IsUUID, Length } from "class-validator";
import {
  LEGACY_SALES_LINE_KIND_VALUES,
  type LegacySalesLineKindValue,
} from "@routeflow/types/api/enums";
import { CurrentUser } from "../../auth/decorators/current-user.decorator";
import { Roles } from "../../auth/decorators/roles.decorator";
import { JwtAuthGuard } from "../../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../../auth/guards/roles.guard";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { LegacyImportSwitchGuard } from "../stage/legacy-import-switch";
import { ItemReviewService } from "./item-review.service";

/** A note is not an item kind a person marks; every other kind is. */
const MARKABLE_KINDS = LEGACY_SALES_LINE_KIND_VALUES.filter((k) => k !== "NOTE");

class SourceItemDto {
  @IsString()
  @Length(1, 500)
  sourceItemKey!: string;
}

export class ConfirmItemMatchDto extends SourceItemDto {
  @IsOptional()
  @IsUUID()
  productId?: string;

  @IsOptional()
  @IsBoolean()
  ignore?: boolean;
}

export class SetItemKindDto extends SourceItemDto {
  @IsIn(MARKABLE_KINDS)
  kind!: LegacySalesLineKindValue;
}

export class SetItemUnitDto extends SourceItemDto {
  @IsString()
  @Length(1, 30)
  unitLabel!: string;
}

/** W-1437 PR-12: item review. Same guards and role as the other legacy-import routes; the tenant comes from the JWT. */
@Controller("legacy-import/review/items")
@UseGuards(LegacyImportSwitchGuard, JwtAuthGuard, RolesGuard)
@Roles(UserRole.TENANT_ADMIN)
export class ItemReviewController {
  constructor(private readonly review: ItemReviewService) {}

  @Get()
  items() {
    return this.review.items();
  }

  @Post("match")
  @HttpCode(HttpStatus.OK)
  match(@Body() dto: ConfirmItemMatchDto, @CurrentUser() user: JwtPayload) {
    return this.review.confirmMatch(user.sub, dto);
  }

  @Post("kind")
  @HttpCode(HttpStatus.OK)
  kind(@Body() dto: SetItemKindDto, @CurrentUser() user: JwtPayload) {
    return this.review.setKind(user.sub, dto);
  }

  @Post("unit")
  @HttpCode(HttpStatus.OK)
  unit(@Body() dto: SetItemUnitDto, @CurrentUser() user: JwtPayload) {
    return this.review.setUnit(user.sub, dto);
  }
}
