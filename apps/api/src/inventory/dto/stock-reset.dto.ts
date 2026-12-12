import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  MinLength,
  Min,
  ValidateNested,
} from "class-validator";
import { Transform, Type } from "class-transformer";
import { STOCK_RESET_LIMITS, STOCK_RESET_SCOPE_KINDS } from "../stock-reset-scope";

/** Row 562 S2a (PLAN §3): the scope. `kind: "all"` ignores the chosen lists. */
export class StockResetScopeDto {
  @IsIn(STOCK_RESET_SCOPE_KINDS)
  kind: "all" | "chosen";

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(STOCK_RESET_LIMITS.maxCategories)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  @MaxLength(100, { each: true })
  categories?: string[];

  @IsOptional()
  @IsBoolean()
  includeUncategorized?: boolean;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(STOCK_RESET_LIMITS.maxPickedProducts)
  @IsUUID("4", { each: true })
  productIds?: string[];
}

/** The target: a whole number, in the base unit (no `unitLabel`) or in one ladder unit. */
export class StockResetTargetDto {
  @IsInt()
  @Min(0)
  @Max(STOCK_RESET_LIMITS.maxTargetPieces)
  qty: number;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  unitLabel?: string | null;
}

export class StockResetPreviewDto {
  @ValidateNested()
  @Type(() => StockResetScopeDto)
  scope: StockResetScopeDto;

  @ValidateNested()
  @Type(() => StockResetTargetDto)
  target: StockResetTargetDto;

  @IsBoolean()
  includeInactive: boolean;
}

/** Row 562 S2b: the apply = the preview's body + the request id (the session id), the reason and the preview's token. */
export class StockResetApplyDto extends StockResetPreviewDto {
  @IsUUID("4")
  requestId: string;

  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @MinLength(3)
  @MaxLength(200)
  reason: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  previewToken: string;
}
