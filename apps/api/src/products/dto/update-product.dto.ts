import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDecimal,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
} from "class-validator";
import { Transform } from "class-transformer";
import type { PackReceivedUnit } from "@routeflow/types";
import { CostUnitDto } from "../../inventory/cost-unit";
import { PACK_READINGS, type PackReading } from "../pack-intro";
import { CostingMethod } from "@prisma/client";
import {
  emptyToNull,
  emptyToUndefined,
  toOptionalDecimalString,
} from "../../common/dto-transforms";

/**
 * MSRP-specific transform: "" / null → null (explicit clear, same convention as
 * unitSku's emptyToNull below) while still coercing a bare JS number (mobile
 * sends msrp as a number, not a string) to the decimal string @IsDecimal() wants.
 */
const toOptionalMsrp = ({ value }: { value: unknown }) =>
  value == null || (typeof value === "string" && value.trim() === "")
    ? null
    : typeof value === "number" && Number.isFinite(value)
      ? String(value)
      : value;

// W-2207: `per` names the unit `standardCost` is typed in (CostUnitDto).
export class UpdateProductDto extends CostUnitDto {
  /**
   * SA-1082 A-1: the variants the person saving a family's price chose to move. No list means nothing moves. The server
   * re-checks each one under the family's lock and moves only those still at the family's price.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(1000)
  @IsUUID("all", { each: true })
  moveVariantIds?: string[];
  @IsOptional() @IsString() name?: string;
  /**
   * Reuse API (one-tx reactivation): with `isActive: true`, the ids of the ACTIVE products blocking the reactivation
   * (a retired code's holder, the same-name product). The server re-derives that set under its locks and refuses unless
   * these are EXACTLY it (else a 409 with the current `holders[]`; HOLDERS_CHANGED only when nothing blocks any more); it then deactivates each in the same transaction.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  deactivateHolderIds?: string[];
  /**
   * Deactivating a FAMILY that still has ACTIVE variants answers a 409 FAMILY_HAS_ACTIVE_VARIANTS with their count.
   * Resend with `confirmCascade: true` to deactivate the family and those variants in one transaction.
   */
  @IsOptional() @IsBoolean() confirmCascade?: boolean;
  @IsOptional() @IsString() sku?: string;
  @IsOptional() @IsString() barcode?: string;
  // "" clears it back to "same as case code" (emptyToNull ⇒ an explicit null write).
  @IsOptional() @Transform(emptyToNull) @IsString() unitSku?: string | null;
  @IsOptional() @IsString() unit?: string;
  @IsOptional() @Transform(toOptionalDecimalString) @IsDecimal() pricePerUnit?: string;
  @IsOptional() @IsString() category?: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
  /** Buyer merchandising flags (P5-01) — surfaced on catalogue tiles + smart collections. */
  @IsOptional() @IsBoolean() isFeatured?: boolean;
  @IsOptional() @IsBoolean() isNew?: boolean;
  @IsOptional() @IsBoolean() isDeal?: boolean;
  /** Requires the tenant's "tobacco_dealer" addon to set true. */
  @IsOptional() @IsBoolean() isTobacco?: boolean;
  /** Full replacement of the imageKeys array — used to reorder or set the default image. */
  @IsOptional() @IsArray() @IsString({ each: true }) imageKeys?: string[];
  @IsOptional() @IsEnum(CostingMethod) costingMethod?: CostingMethod;
  @IsOptional() @Transform(toOptionalDecimalString) @IsDecimal() standardCost?: string;
  // MSRP (suggested retail price) — per PIECE, display-only, never money math.
  // Flag-gated service-side (flag.msrp); "" clears an existing value (emptyToNull
  // ⇒ an explicit null write); 0 is normalized to null service-side too.
  @IsOptional() @Transform(toOptionalMsrp) @IsDecimal() msrp?: string | null;
  // Whole pieces per box, 1 or more; null/absent = unboxed (@IsOptional skips both). 0 or -3 would unbox silently.
  @IsOptional() @IsInt() @Min(1) unitsPerBox?: number;
  // SA-946: what the price was for when a pack is introduced on a product with stock or cost. An answer, never a column.
  @IsOptional() @IsIn(PACK_READINGS) packReading?: PackReading;
  // W-2213: the same question for what came in ("each": every bill by its own cost) and what was counted by hand.
  @IsOptional() @IsIn([...PACK_READINGS, "each"]) receivedReading?: PackReceivedUnit;
  @IsOptional() @IsIn(PACK_READINGS) handReading?: PackReading;
  // W-2159: what the COST was entered for, when it differs from the stock answer. An answer, never a column.
  @IsOptional() @IsIn(PACK_READINGS) costAnswer?: PackReading;
  // SA-797 (row 218): the pack the form READ when it opened, sent with a save that carries `unit`. The
  // server compares them under the pack lock: a 409 PRODUCT_PACK_STALE when any moved. A check, never written.
  @IsOptional() @IsString() expectedUnit?: string;
  @IsOptional() @IsInt() expectedUnitsPerBox?: number | null;
  @IsOptional() @IsUUID() expectedTenantUnitId?: string | null;
  // Low-stock thresholds (B858: the CSV import updates them through this DTO, never raw prisma).
  @IsOptional() @IsInt() @Min(0) reorderPoint?: number;
  @IsOptional() @IsInt() @Min(0) reorderQty?: number;
  // Tolerant tiers: "" → absent, numbers coerced to strings ("" used to 400 the
  // whole save — see fix/tier-pricing-save).
  @IsOptional() @Transform(toOptionalDecimalString) @IsDecimal() priceTier2?: string;
  @IsOptional() @Transform(toOptionalDecimalString) @IsDecimal() priceTier3?: string;
  @IsOptional() @Transform(toOptionalDecimalString) @IsDecimal() priceTier4?: string;
  @IsOptional() @Transform(toOptionalDecimalString) @IsDecimal() priceTier5?: string;
  // M2: "" / null = UNLINK (a standalone product), never "unchanged": a form that clears the select must reach update() as null.
  @IsOptional() @Transform(emptyToNull) @IsUUID() parentProductId?: string | null;
  @IsOptional() @IsString() variantName?: string;
  // Phase 4 (subcategories): emptyToNull so clearing the select removes the tag.
  @IsOptional() @Transform(emptyToNull) @IsUUID() trackedCategoryId?: string | null;
  @IsOptional() @Transform(emptyToNull) @IsUUID() trackedSubcategoryId?: string | null;

  /**
   * Regulatory reporting config. The vocabulary is validated service-side against
   * the section's reportTemplate (regulated/template-registry.ts). "" clears.
   */
  @IsOptional()
  @Transform(emptyToNull)
  @IsString()
  @MaxLength(20)
  regItemType?: string | null;

  @IsOptional()
  @Transform(emptyToNull)
  @IsString()
  @MaxLength(20)
  regUomCase?: string | null;

  @IsOptional()
  @Transform(emptyToNull)
  @IsString()
  @MaxLength(20)
  regUomUnit?: string | null;
}
