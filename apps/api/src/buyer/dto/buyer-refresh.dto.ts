import { ApiPropertyOptional } from "@nestjs/swagger";
import { IsOptional, IsString } from "class-validator";

export class BuyerRefreshDto {
  /**
   * Optional: Expo mobile sends the refresh token in the body. Web may instead present it via the httpOnly
   * `rf_buyer_refresh` cookie (B355 / SA-1419 S1), in which case the body may be empty: the controller reads
   * the cookie first and falls back to this field.
   */
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  refreshToken?: string;
}
