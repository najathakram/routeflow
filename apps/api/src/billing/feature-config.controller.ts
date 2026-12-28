import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Put,
  UseGuards,
} from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { IsBoolean, IsOptional, IsString, MinLength } from "class-validator";
import { ReviewedWriteDto } from "../platform-admin/dto/reviewed-write.dto";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { SuperAdminGuard } from "../tenant/super-admin.guard";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { FeatureConfigService, type FeatureConfigModeState } from "./feature-config.service";
import { FeatureChangeService } from "../platform-admin/feature-change.service";
import { PlatformScoped } from "../tenant/platform-scoped.decorator";

export class SetFeatureConfigDto extends ReviewedWriteDto {
  @IsString() @MinLength(1) mode: string;
  /** W-1954 A5-api: the mode the admin saw (null = not set); a different stored mode = 409 CHANGED. Absent = no check. */
  @IsOptional() @IsString() expectedValue?: string | null;
  /** W-2589: go on although the business has open orders or repeating invoices (the invoice switch). */
  @IsOptional() @IsBoolean() acknowledged?: boolean;
}

/**
 * Feature grants v2 brief C (PR-4). Platform-admin surface for reading/writing a tenant's
 * per-feature config mode. Deliberately its own controller/file (not added to
 * `PlatformAdminController`, which brief C does not own) — same `@Controller("platform-admin")`
 * prefix, mirroring how `PlatformAdminBuyersController` already shares that prefix from its own
 * file.
 */
@ApiTags("platform-admin")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, SuperAdminGuard)
@PlatformScoped()
@Controller("platform-admin")
export class FeatureConfigController {
  constructor(
    private readonly featureConfig: FeatureConfigService,
    // Registered in PlatformAdminModule, which provides it. A VALUE import: a type-only one injects nothing.
    private readonly featureChanges: FeatureChangeService,
  ) {}

  @Get("tenants/:id/feature-config/:key")
  @ApiOperation({ summary: "Read a tenant's effective config mode for a feature key" })
  getState(@Param("id") id: string, @Param("key") key: string): Promise<FeatureConfigModeState> {
    return this.featureConfig.getState(id, key);
  }

  @Put("tenants/:id/feature-config/:key")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Set a tenant's config mode for a feature key" })
  async setState(
    @Param("id") id: string,
    @Param("key") key: string,
    @Body() dto: SetFeatureConfigDto,
    @CurrentUser() admin: JwtPayload,
  ) {
    if (dto.dryRun) {
      const [inputsHash, preview] = await Promise.all([
        this.featureChanges.inputsHash(id),
        this.featureConfig.previewMode(id, key, dto.mode),
      ]);
      const stale =
        (dto.expected != null && inputsHash !== dto.expected) ||
        (dto.expectedValue !== undefined && dto.expectedValue !== preview.before);
      return { inputsHash, stale, ...preview };
    }
    await this.featureChanges.assertFresh(id, dto.expected); // no expected = no check
    // expectedValue is compared inside the write (one statement), not here: two admins cannot both pass.
    // trailing arguments only when sent: absent means "no check" / "not acknowledged"
    const extra: [expected?: string | null, acknowledged?: boolean] = dto.acknowledged
      ? [dto.expectedValue, true]
      : dto.expectedValue === undefined
        ? []
        : [dto.expectedValue];
    const saved = await this.featureConfig.set(id, key, dto.mode, dto.reason, admin.sub, ...extra);
    const state = await this.featureConfig.getState(id, key);
    return saved === false ? { ...state, historyNotSaved: true as const } : state;
  }

  @Delete("tenants/:id/feature-config/:key")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Clear a tenant's config mode override, reverting to the registry default",
  })
  async clearState(
    @Param("id") id: string,
    @Param("key") key: string,
    @CurrentUser() admin: JwtPayload,
  ): Promise<FeatureConfigModeState> {
    await this.featureConfig.clear(id, key, "cleared via platform-admin", admin.sub);
    return this.featureConfig.getState(id, key);
  }
}
