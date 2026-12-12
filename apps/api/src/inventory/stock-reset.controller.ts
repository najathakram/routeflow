import { Body, Controller, HttpCode, Param, ParseUUIDPipe, Post, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { Roles } from "../auth/decorators/roles.decorator";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { RequirePermission } from "../auth/permissions/permission.decorators";
import { StockResetApplyDto, StockResetPreviewDto } from "./dto/stock-reset.dto";
import { StockResetApplyService } from "./stock-reset-apply";
import { StockResetService } from "./stock-reset.service";

/**
 * Row 562 (specs/inventory-reset/PLAN.md §3): reset stock counts to zero or a number before a full count. Operators
 * and account admins (the role hierarchy); "All products" is account-admin only, decided in the service by the one
 * fail-closed `mayResetScope`. The preview writes nothing; the apply (S2b) goes through the count engine.
 */
@Controller("inventory/stock-resets")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.OPERATOR)
@RequirePermission("CATALOG")
export class StockResetController {
  constructor(
    private readonly resets: StockResetService,
    private readonly applies: StockResetApplyService,
  ) {}

  @Post("preview")
  @HttpCode(200)
  preview(@CurrentUser() user: JwtPayload, @Body() dto: StockResetPreviewDto) {
    return this.resets.preview(user, dto);
  }

  /** The apply: 200 with the outcome (a retry of the same request id answers the same way). */
  @Post()
  @HttpCode(200)
  apply(@CurrentUser() user: JwtPayload, @Body() dto: StockResetApplyDto) {
    return this.applies.apply(user, dto);
  }

  /** Finishes a reset that stopped part-way; the stored scope decides who may (an All reset needs an account admin). */
  @Post(":id/finish")
  @HttpCode(200)
  finish(@CurrentUser() user: JwtPayload, @Param("id", new ParseUUIDPipe()) id: string) {
    return this.applies.finish(user, id);
  }
}
