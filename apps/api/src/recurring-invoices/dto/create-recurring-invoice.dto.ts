import {
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsISO8601,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
  ValidateNested,
  ArrayMinSize,
} from "class-validator";
import { Type } from "class-transformer";
import { RecurringFrequency } from "@prisma/client";
import { PIECE_LABEL } from "@routeflow/pricing";
import { IsOptionalNotNull } from "../../common/validators/optional-not-null";
import { IsTaxRateFraction } from "../../common/is-tax-rate-fraction.validator";

export class RecurringInvoiceItemDto {
  @IsString() description: string;
  @IsOptional() @IsUUID() productId?: string;
  /**
   * B646 / SA-135: for a BOXED product (unitsPerBox > 1) `qty` counts BOXES and `unitPrice` is the
   * per-box price (2.5 on a 12-pack = 2 boxes + 6 pieces). Generation stores the invoice line in
   * pieces (qty 30). For any other product it counts units. The update DTO inherits this field.
   */
  @IsNumber() @Min(0.001) qty: number;
  @IsNumber() @Min(0) unitPrice: number;
  /** W-3898: "Piece" = `qty` counts pieces, as the form showed the line. Absent: as described above. */
  @IsOptional() @IsIn([PIECE_LABEL]) unitLabel?: string;
  /** W-3898: the product's `updatedAt` as the window read it; a "for one piece" answer since then moves this line too. */
  @IsOptional() @IsISO8601() productUpdatedAt?: string;
  /** W-3898: the box size it read with it; null: none. */
  @IsOptional() @IsInt() productUnitsPerBox?: number | null;
  @IsOptionalNotNull() @IsNumber() @Min(0) discount?: number;
  /** A FRACTION (0.08875 = 8.875%). @Max(1): a percent sent by mistake is a 400 (R5-1, B296). */
  @IsOptionalNotNull() @IsNumber() @Min(0) @Max(1) @IsTaxRateFraction() taxRate?: number;
}

export class CreateRecurringInvoiceDto {
  @IsUUID() customerId: string;
  @IsEnum(RecurringFrequency) frequency: RecurringFrequency;
  @IsOptional() @IsNumber() @Min(0) @Max(6) dayOfWeek?: number;
  @IsOptional() @IsNumber() @Min(1) @Max(28) dayOfMonth?: number;
  @IsOptional() @IsBoolean() autoSend?: boolean;
  @IsOptional() @IsString() notes?: string;
  @IsOptional() @IsString() terms?: string;
  @IsOptionalNotNull() @IsNumber() @Min(0) discount?: number;
  @IsOptionalNotNull() @IsNumber() @Min(0) shippingFee?: number;
  @IsDateString() nextRunAt: string;
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => RecurringInvoiceItemDto)
  items: RecurringInvoiceItemDto[];
}
