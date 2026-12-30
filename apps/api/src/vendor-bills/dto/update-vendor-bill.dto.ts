import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from "class-validator";
import { Type } from "class-transformer";
import { VendorBillItemDto } from "./create-vendor-bill.dto";
import { IsOptionalNotNull } from "../../common/validators/optional-not-null";

/**
 * PATCH /vendor-bills/:id body. F4-003: types the previously untyped `@Body()
 * any`. Mirrors the web UpdateVendorBillDto (supplierId?, billDate?, dueDate?,
 * notes?, items?). A received or paid bill takes only the service's POSTED_BILL_FIELDS.
 */
export class UpdateVendorBillDto {
  @IsOptional() @IsString() supplierId?: string;
  @IsOptional() @IsString() billDate?: string;
  @IsOptional() @IsString() dueDate?: string;
  /** Net-terms label as entered on the bill. Persisted verbatim — see
   * CreateVendorBillDto.termsLabel; the server does not derive dueDate from it. */
  @IsOptional() @IsString() @MaxLength(40) termsLabel?: string;
  @IsOptional() @IsString() notes?: string;
  /** The supplier's own invoice number; stored normalized and used for dedup. */
  @IsOptional() @IsString() supplierInvoiceNumber?: string;
  /** Operator override after the duplicate warning (same as create). */
  @IsOptional() @IsBoolean() allowDuplicate?: boolean;
  /** Sales tax as printed. Omit to keep the stored tax; totalOwed refolds it. */
  @IsOptionalNotNull() @IsNumber() @Min(0) taxAmount?: number;

  /** Absent = keep the lines. B292: an empty list would delete every line, so it is a 400. */
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => VendorBillItemDto)
  items?: VendorBillItemDto[];
}
