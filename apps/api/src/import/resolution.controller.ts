import { Body, Controller, Get, Param, Patch, Post, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { Roles } from "../auth/decorators/roles.decorator";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { CostRead, redactProductRow, redactProductRows } from "../common/cost-fields";
import { VariantResolutionService } from "./variant-resolution.service";
import {
  CompleteSetupDto,
  CreateBrandNewDto,
  CreateVariantDto,
  MatchExistingDto,
} from "./dto/resolution.dto";

import { RequirePermission } from "../auth/permissions/permission.decorators";
/**
 * Variant resolution for unmatched scanned/imported lines (spec §5) + the
 * "Finish setup" queue for incomplete products. TENANT_ADMIN satisfies
 * @Roles(OPERATOR).
 */
@RequirePermission("CATALOG")
@Controller("import/resolution")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.OPERATOR)
export class ResolutionController {
  constructor(private readonly resolution: VariantResolutionService) {}

  @CostRead(redactProductRow)
  @Post("variant")
  createVariant(@Body() dto: CreateVariantDto) {
    return this.resolution.createVariant(dto);
  }

  @CostRead(redactProductRow)
  @Post("brand-new")
  createBrandNew(@Body() dto: CreateBrandNewDto, @CurrentUser() user: JwtPayload) {
    return this.resolution.createBrandNew(dto, user);
  }

  @Post("match")
  matchExisting(@Body() dto: MatchExistingDto) {
    return this.resolution.matchExisting(dto);
  }

  /** Products still needing setup (brand-new, unconfirmed). */
  @CostRead(redactProductRows)
  @Get("incomplete")
  listIncomplete() {
    return this.resolution.listIncomplete();
  }

  @CostRead(redactProductRow)
  @Patch(":id/complete")
  complete(
    @Param("id") id: string,
    @Body() dto: CompleteSetupDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.resolution.completeSetup(id, dto, user);
  }
}
