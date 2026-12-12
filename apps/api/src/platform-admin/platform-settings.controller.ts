import { Body, Controller, HttpCode, HttpStatus, Param, Put, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { IsBoolean, IsDefined, IsOptional, IsString, Matches, MaxLength } from "class-validator";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { SuperAdminGuard } from "../tenant/super-admin.guard";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { PlatformScoped } from "../tenant/platform-scoped.decorator";
import { PolicyService } from "../policy/policy.service";

export class SetPlatformSettingDto {
  /** The new value, validated by the policy registry's own schema (400 POLICY_VALUE_INVALID). */
  @IsDefined() value: unknown;
  /** Required, shown in History: a blank one is a 400. */
  @IsString()
  @MaxLength(500)
  @Matches(/\S/, { message: "reason must not be blank" })
  reason: string;
  /** The `expectedHash` the page read (a dry run returns it); present and stale = 409 FEATURE_INPUTS_CHANGED, cause CHANGED. */
  @IsOptional() @IsString() expected?: string;
  /** Check and return what would change with the server's `confirm`; writes nothing. */
  @IsOptional() @IsBoolean() dryRun?: boolean;
}

/**
 * W-1954 A5-api: the back office changes one business's policy setting through the same review shape as a feature
 * change: reason, `expected`, dry run. Always actor kind "platform" (the customer route is `PolicyController`, "customer").
 * TENANT scope only: a per-customer or per-category value is the customer's own choice.
 */
@ApiTags("platform-admin")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, SuperAdminGuard)
@PlatformScoped()
@Controller("platform-admin")
export class PlatformSettingsController {
  constructor(private readonly policies: PolicyService) {}

  @Put("tenants/:id/settings/:key")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Set (or dry-run) one business's policy setting, reason required" })
  async set(
    @Param("id") id: string,
    @Param("key") key: string,
    @Body() dto: SetPlatformSettingDto,
    @CurrentUser() admin: JwtPayload,
  ) {
    const params = {
      tenantId: id,
      key,
      scopeType: "TENANT" as const,
      scopeId: null,
      value: dto.value,
      reason: dto.reason,
      actor: { id: admin.sub ?? null, name: admin.username ?? null },
      actorKind: "platform" as const,
    };
    if (dto.dryRun) {
      const preview = await this.policies.previewSet(params);
      return { ...preview, stale: dto.expected != null && dto.expected !== preview.expectedHash };
    }
    const row = await this.policies.set({ ...params, expected: dto.expected });
    return { id: row.id, key: row.key, scopeType: row.scopeType, value: row.value };
  }
}
