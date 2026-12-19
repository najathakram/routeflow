import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  IsUUID,
  Min,
  ValidateNested,
} from "class-validator";

/** Rows per apply: a local copy (the API never value-imports `@routeflow/types`), pinned equal in payment-match.spec.ts. */
export const MAX_MATCH_ROWS = 100;

/** W-1491 P3: POST /payment-review/match/preview. */
export class MatchPreviewDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_MATCH_ROWS)
  @IsUUID("all", { each: true })
  advanceIds!: string[];
}

/** One planned row, sent back as the preview issued it. All four fields are REQUIRED (D10): no unchecked apply. */
export class MatchRowDto {
  @IsUUID() advanceId!: string;
  @IsUUID() invoiceId!: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @IsPositive() amount!: number;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) seenBalance!: number;
  /** Echoed by the preview; ignored on apply. */
  @IsOptional() @IsString() invoiceNumber?: string;
}

/** W-1491 P3: POST /payment-review/match/apply. */
export class MatchApplyDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_MATCH_ROWS)
  @ValidateNested({ each: true })
  @Type(() => MatchRowDto)
  rows!: MatchRowDto[];
}
