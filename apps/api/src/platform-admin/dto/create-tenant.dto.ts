import {
  IsString,
  MinLength,
  MaxLength,
  Matches,
  IsEmail,
  IsOptional,
  IsIn,
  IsInt,
  Min,
  Max,
} from "class-validator";
import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { WORKSPACE_ID_SHAPE } from "../../common/workspace-id";
import { PLAN_KEYS } from "../../billing/plan-catalog.constants";
import { TENANT_CLASS_VALUES } from "../../tenant/tenant-class";
import { IsTenantTimeZone } from "../../common/is-tenant-time-zone.validator";

export class CreateTenantDto {
  @ApiProperty()
  @IsString()
  @Matches(WORKSPACE_ID_SHAPE, {
    message: "slug must be 3-30 lowercase alphanumeric/hyphen chars",
  })
  slug: string;

  @ApiProperty()
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  businessName: string;

  @ApiProperty()
  @IsEmail()
  adminEmail: string;

  @ApiProperty()
  @IsString()
  @MinLength(3)
  @MaxLength(50)
  adminUsername: string;

  // B03-class fix (2026-09-12): matches the platform-wide password policy
  // (reset-password, buyer register/change-password, self-signup
  // register-tenant.dto.ts) — this used to enforce only @MinLength(8), the
  // exact pre-fix B03 gap, on a DTO nobody had ever pinned with a test.
  @ApiPropertyOptional({
    description:
      "Admin password. If omitted, a secure temporary password is auto-generated. Min 8 chars, must contain uppercase, lowercase, and a number or special character.",
  })
  @IsOptional()
  @IsString()
  @MinLength(8)
  @Matches(/^(?=.*[a-z])(?=.*[A-Z])(?=.*[\d\W_])/, {
    message:
      "adminPassword must contain at least one uppercase letter, one lowercase letter, and one number or special character",
  })
  adminPassword?: string;

  @ApiPropertyOptional({ enum: PLAN_KEYS, default: "STARTER" })
  @IsOptional()
  @IsIn(PLAN_KEYS)
  plan?: (typeof PLAN_KEYS)[number];

  @ApiPropertyOptional({
    description: "Trial length override in days (default: TRIAL_LENGTH_DAYS)",
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(90)
  trialLengthDays?: number;

  @ApiPropertyOptional({
    enum: ["trial", "active"],
    description:
      'How the tenant starts. "trial" requires trialLengthDays; "active" is activated by the caller ' +
      "right after create, so the welcome email carries no trial line or Pay now link. Absent = legacy trial.",
  })
  @IsOptional()
  @IsIn(["trial", "active"])
  startMode?: "trial" | "active";

  @ApiPropertyOptional({
    enum: TENANT_CLASS_VALUES,
    description:
      "Explicit tenant class override. Defaults to the slug's own classification " +
      "(classifyTenantSlug); a caller-supplied PRODUCTION that contradicts the slug's own " +
      "class is rejected (REG-743-F7).",
  })
  @IsOptional()
  @IsIn(TENANT_CLASS_VALUES)
  class?: (typeof TENANT_CLASS_VALUES)[number];

  // SA-738 rule 4 / R16-4: REQUIRED, no silent default. The super-admin create form must send it
  // (the web time-zone select lands with the MacBook UI PR); a missing or invalid zone is a 400.
  @ApiProperty({
    description:
      "The business's IANA time zone (e.g. America/Chicago), written into the new TenantConfig " +
      "row. It sets the tenant's day boundary for sales, invoices and reports.",
  })
  @IsString()
  @IsTenantTimeZone()
  timezone: string;
}
