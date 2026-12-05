import { Body, Controller, Post, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { Roles } from "../auth/decorators/roles.decorator";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { PlanFlagGuard } from "../billing/plan-flag.guard";
import { RequirePlanFlag } from "../billing/require-plan-flag.decorator";
import { RequireAllPermissions } from "../auth/permissions/permission.decorators";
import { InlineReturnsService } from "./inline-returns.service";
import { CreditMemoQuoteDto } from "./dto/quote-inline-return.dto";
import { CaptureInlineReturnDto } from "./dto/capture-inline-return.dto";

/**
 * B1660 PR-3a: the Credit memo form's door into the inline-returns engine (owner ruling 2026-12-04: "All plans"). No
 * `@RequireAddon`: the engine's "credit-memo" door skips only the `orders_inline_returns` check (`UNGATED_INLINE_RETURN_DOORS`),
 * and every other check runs. Staff only, the credit-notes controller's plan gate; a memo always resolves to store credit.
 * An OPERATOR needs ORDERS AND FINANCE (all-of): a memo with products writes a Return and moves stock (ORDERS) and mints
 * credit (FINANCE), and "just an amount" is the credit-notes controller's FINANCE-only route (C-26).
 */
@RequireAllPermissions("ORDERS", "FINANCE")
@Controller("credit-memos")
@UseGuards(JwtAuthGuard, RolesGuard, PlanFlagGuard)
@Roles(UserRole.OPERATOR, UserRole.TENANT_ADMIN)
@RequirePlanFlag("flag.credit_notes")
export class CreditMemoController {
  constructor(private readonly inlineReturns: InlineReturnsService) {}

  @Post("quote")
  quote(@Body() dto: CreditMemoQuoteDto, @CurrentUser() user: JwtPayload) {
    return this.inlineReturns.quote(dto, user, "credit-memo");
  }

  @Post()
  create(@Body() dto: CaptureInlineReturnDto, @CurrentUser() user: JwtPayload) {
    return this.inlineReturns.capture({ ...dto, resolution: "STORE_CREDIT" }, user, "credit-memo");
  }
}
