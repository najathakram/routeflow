import { IsDateString, IsIn, IsOptional, IsString, MaxLength } from "class-validator";

/** W-2476: the Backorder report's query. `status` is `live` (default) or `all` (adds delivered orders). */
export class BackorderReportQueryDto {
  @IsOptional() @IsDateString() from?: string;
  @IsOptional() @IsDateString() to?: string;
  @IsOptional() @IsString() @MaxLength(64) customerId?: string;
  @IsOptional() @IsString() @MaxLength(64) productId?: string;
  @IsOptional() @IsIn(["live", "all"]) status?: "live" | "all";
}
