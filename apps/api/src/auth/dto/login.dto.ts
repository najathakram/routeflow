import { ApiProperty } from "@nestjs/swagger";
import { IsNotEmpty, IsOptional, IsString } from "class-validator";

export class LoginDto {
  @ApiProperty({ example: "driver" })
  @IsString()
  @IsNotEmpty()
  username: string;

  @ApiProperty({ example: "password" })
  @IsString()
  @IsNotEmpty()
  password: string;

  /** W-2916: the business to look in, and nowhere else. It wins over X-Tenant-Slug. */
  @IsOptional()
  @IsString()
  tenantId?: string;
}
