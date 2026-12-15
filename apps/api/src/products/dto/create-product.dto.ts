import {
  IsBoolean,
  IsDecimal,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  Min,
} from "class-validator";
import { Transform } from "class-transformer";
import { CostUnitDto } from "../../inventory/cost-unit";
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
export class CreateProductDto extends CostUnitDto {
  @IsString() name: string;
  @IsOptional() @IsString() sku?: string;
  @IsOptional() @IsString() barcode?: string;
  // Optional retail-unit (inner piece) code; unset ⇒ read sites fall back to the
  // case `sku`. "" is treated as absent, same as a form that never touched the field.
  @IsOptional() @Transform(emptyToUndefined) @IsString() unitSku?: string;
  @IsString() unit: string;
  // Coerce a numeric price (mobile sends a number) to the decimal string Prisma
  // wants — the tier fields below already do this; the base price was missed,
  // which 400'd every mobile product create/edit.
  @Transform(toOptionalDecimalString)
  @IsDecimal()
  @Matches(/^\d+(\.\d+)?$/, { message: "pricePerUnit must be non-negative" })
  pricePerUnit: string; // Decimal as string for Prisma
  @IsOptional() @IsString() category?: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
  /** Requires the tenant's "tobacco_dealer" addon to set true. */
  @IsOptional() @IsBoolean() isTobacco?: boolean;
  @IsOptional() @IsEnum(CostingMethod) costingMethod?: CostingMethod;
  @IsOptional() @Transform(toOptionalDecimalString) @IsDecimal() standardCost?: string;
  // MSRP (suggested retail price) — per PIECE, display-only, never money math.
  // Flag-gated service-side (flag.msrp); "" clears; 0 is normalized to null.
  @IsOptional() @Transform(toOptionalMsrp) @IsDecimal() msrp?: string | null;
  // Whole pieces per box, 1 or more; null/absent = unboxed (@IsOptional skips both). 0 or -3 would unbox silently.
  @IsOptional() @IsInt() @Min(1) unitsPerBox?: number;
  // Low-stock thresholds (B858: the CSV import sets them on a new product in the same write).
  @IsOptional() @IsInt() @Min(0) reorderPoint?: number;
  @IsOptional() @IsInt() @Min(0) reorderQty?: number;
  // Tolerant tiers: "" → absent, numbers coerced to strings ("" used to 400 the
  // whole save — see fix/tier-pricing-save).
  @IsOptional() @Transform(toOptionalDecimalString) @IsDecimal() priceTier2?: string;
  @IsOptional() @Transform(toOptionalDecimalString) @IsDecimal() priceTier3?: string;
  @IsOptional() @Transform(toOptionalDecimalString) @IsDecimal() priceTier4?: string;
  @IsOptional() @Transform(toOptionalDecimalString) @IsDecimal() priceTier5?: string;
  @IsOptional() @Transform(emptyToUndefined) @IsUUID() parentProductId?: string;
  @IsOptional() @IsString() variantName?: string;
  // Phase 4 (subcategories): optional regulated section + finer subcategory.
  // emptyToNull so an empty select CLEARS the tag; the service validates that the
  // subcategory belongs to the chosen section.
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
