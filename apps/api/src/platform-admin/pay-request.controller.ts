import { Body, Controller, Get, Param, ParseUUIDPipe, Post, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import { IsBoolean, IsOptional, IsString, MaxLength } from "class-validator";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { PayRequestService } from "../billing/pay-request.service";
import { PlatformScoped } from "../tenant/platform-scoped.decorator";
import { SuperAdminGuard } from "../tenant/super-admin.guard";

export class PayRequestDto {
  /** A line of the staff member's own, printed in the mail. */
  @IsOptional()
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @MaxLength(500)
  note?: string;

  /** They canceled their own trial and staff ask anyway. */
  @IsOptional()
  @IsBoolean()
  anyway?: boolean;
}

/** W-2917: Ask to Pay. No amount in the body: the price is always the server's. */
@ApiTags("platform-admin")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, SuperAdminGuard)
@PlatformScoped()
@Controller("platform-admin")
export class PayRequestController {
  constructor(private readonly requests: PayRequestService) {}

  @Get("tenants/:id/pay-request")
  @ApiOperation({ summary: "What Ask to Pay would send, to whom, and the last request" })
  view(@Param("id", ParseUUIDPipe) id: string) {
    return this.requests.view(id);
  }

  @Post("tenants/:id/pay-request")
  @ApiOperation({ summary: "Mail the business's admins RouteFlow's own billing address" })
  ask(
    @Param("id", ParseUUIDPipe) id: string,
    @Body() dto: PayRequestDto,
    @CurrentUser() admin: JwtPayload,
  ) {
    return this.requests.ask(id, admin.sub, dto);
  }
}
