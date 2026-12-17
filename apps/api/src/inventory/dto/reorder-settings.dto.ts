import { IsInt, IsOptional, Max, Min } from "class-validator";

/** W-2258 (B360): replaces `@Body() dto: any` on PATCH products/:productId/reorder-settings (columns are Int?). */
export class ReorderSettingsDto {
  @IsOptional() @IsInt() @Min(0) @Max(1_000_000_000) reorderPoint?: number;
  @IsOptional() @IsInt() @Min(0) @Max(1_000_000_000) reorderQty?: number;
}
