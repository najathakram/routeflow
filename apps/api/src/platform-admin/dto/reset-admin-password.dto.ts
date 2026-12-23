import { ApiPropertyOptional } from "@nestjs/swagger";
import { IsBoolean, IsNotEmpty, IsOptional, IsString, MaxLength } from "class-validator";

/**
 * Optional body of POST platform-admin/tenants/:id/reset-admin-password. No body resets the admin the support
 * console would sign in as (the first ACTIVE admin, oldest first); a `userId` names one admin of this business.
 */
export class ResetAdminPasswordDto {
  @ApiPropertyOptional({ description: "The business admin to reset. Omitted: the default admin." })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  userId?: string;

  @ApiPropertyOptional({
    description: "Let an admin who has not confirmed their email in, with the temporary password.",
  })
  @IsOptional()
  @IsBoolean()
  letIn?: boolean;
}
