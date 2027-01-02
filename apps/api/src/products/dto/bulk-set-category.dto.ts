import { Transform } from "class-transformer";
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsNotEmpty,
  IsString,
  MaxLength,
} from "class-validator";
import { RULE_TARGETS_MAX_PER_REQUEST } from "../../selling-restrictions-admin/dto/rule-targets.dto";

/** POST /products/bulk-category/undo. */
export class UndoSetCategoryDto {
  /** Made by the page, one for a press: a repeat after a lost answer gets the first answer, and Undo names it. */
  @IsString() @IsNotEmpty() @MaxLength(64) pressId: string;
}

/** POST /products/bulk-category: as many products as "Select all matching" can tick. */
export class BulkSetCategoryDto extends UndoSetCategoryDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(RULE_TARGETS_MAX_PER_REQUEST)
  @ArrayUnique()
  @IsString({ each: true })
  ids: string[];

  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  category: string;
}
