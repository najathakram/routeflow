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
import { IsBoolean, IsOptional, IsString, Matches, MinLength } from "class-validator";
import { ConflictException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { SuperAdminGuard } from "../tenant/super-admin.guard";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { FeatureConfigService, type FeatureConfigModeState } from "./feature-config.service";
import { FeatureChangeService } from "../platform-admin/feature-change.service";
import { PlatformScoped } from "../tenant/platform-scoped.decorator";

export class SetFeatureConfigDto {
  @IsString() @MinLength(1) mode: string;
  /** A reason is required and is shown in History: a blank one is a 400. */
  @IsString() @MinLength(1) @Matches(/\S/, { message: "reason must not be blank" }) reason: string;
  /** W-1954 A1: the Setup tab's change-set hash; present and stale = 409 FEATURE_INPUTS_CHANGED. */
  @IsOptional() @IsString() expected?: string;
  /** W-1954 A5-api: the mode the admin saw (null = not set); a different stored mode = 409 CHANGED. Absent = no check. */
  @IsOptional() @IsString() expectedValue?: string | null;
  /** W-1954 A5-api: check and return what would change, with the server's `confirm`; writes nothing. */
  @IsOptional() @IsBoolean() dryRun?: boolean;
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
      return { inputsHash, stale: dto.expected != null && inputsHash !== dto.expected, ...preview };
    }
    await this.featureChanges.assertFresh(id, dto.expected); // no expected = no check
    if (
      dto.expectedValue !== undefined &&
      (await this.featureConfig.storedMode(id, key)) !== dto.expectedValue
    ) {
      throw new ConflictException({
        statusCode: 409,
        code: API_ERROR_CODES.FEATURE_INPUTS_CHANGED,
        message: "Changed by someone else. Nothing was saved. Reload and review again.",
        cause: "CHANGED",
      });
    }
    await this.featureConfig.set(id, key, dto.mode, dto.reason, admin.sub);
    return this.featureConfig.getState(id, key);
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
