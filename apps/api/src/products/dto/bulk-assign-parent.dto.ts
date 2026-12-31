import {
  ArrayMinSize,
  IsArray,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateIf,
  ValidateNested,
} from "class-validator";
import { Transform, Type } from "class-transformer";

class BulkAssignParentItemDto {
  @IsUUID() id: string;
  @IsString() @MaxLength(200) variantName: string;
  /** W-3743: the family the page saw it in (null = none). Moved elsewhere since: reported, not overwritten. */
  @IsOptional() @IsUUID() seenParentId?: string | null;
}

/**
 * Promote existing standalone products to variants of `parentProductId` in one
 * request ("Group as variants of…"). Each assignment carries the flavor name the
 * product should keep as a variant.
 *
 * W-3743: `familyName` instead of the id finds the heading with that name or makes it, and `linkId` (one for the whole
 * press, however many requests) is what the Undo takes back. With either of them a request has at most 200 products.
 */
export class BulkAssignParentDto {
  @ValidateIf((o: BulkAssignParentDto) => o.familyName == null || o.parentProductId !== undefined)
  @IsUUID()
  parentProductId?: string;

  /** Read only without a parentProductId. */
  @IsOptional()
  @Transform(({ value }) => (typeof value === "string" ? value.trim().replace(/\s+/g, " ") : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  familyName?: string;

  @IsOptional() @IsUUID() linkId?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => BulkAssignParentItemDto)
  assignments: BulkAssignParentItemDto[];
}

/** POST /products/family-links/undo: 200 products a call; `after` is the `next` of the answer before. */
export class UndoFamilyLinkDto {
  @IsUUID() linkId: string;
  @IsOptional() @IsUUID() after?: string;
}
