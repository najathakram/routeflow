import { Type } from "class-transformer";
import {
  IsArray,
  IsISO8601,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from "class-validator";
import { IsOptionalNotNull } from "../../common/validators/optional-not-null";

export class CreateCreditNoteLineDto {
  @IsString()
  @IsNotEmpty()
  invoiceItemId!: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  amount!: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001)
  qty?: number;
}

export class CreateCreditNoteDto {
  @IsString()
  @IsNotEmpty()
  customerId!: string;

  /** Optional source invoice. Absent = a standalone credit for this customer. */
  @IsOptional()
  @IsString()
  invoiceId?: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(1_000_000)
  amount!: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateCreditNoteLineDto)
  items?: CreateCreditNoteLineDto[];

  /** ISO date; the service additionally requires it to be in the future. */
  @IsOptional()
  @IsISO8601()
  expiresAt?: string;

  /** IF-2c0: the source invoice's updatedAt as the caller saw it; a mismatch is 409 INVOICE_STALE. */
  @IsOptional()
  @IsISO8601()
  expectedInvoiceUpdatedAt?: string;

  /**
   * W-1884: this memo credits what was paid beyond this invoice total (the total the edit review showed). The server
   * bounds the amount by the cash paid beyond it and not yet credited by an earlier memo of this invoice. Needs an invoiceId.
   */
  @IsOptionalNotNull()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1_000_000)
  excessOverTotal?: number;

  // ---- Deprecated, accepted-and-ignored -------------------------------------------------
  // The global ValidationPipe runs forbidNonWhitelisted, and the deployed web bundle still
  // posts these two. They have no columns on CreditNote and the service already drops them.
  // Keeping them declared is what stops this DTO from 400-ing every in-flight client.
  // Remove once the old bundle has aged out of caches.
  @IsOptional()
  @IsString()
  issueDate?: string;

  @IsOptional()
  @IsString()
  notes?: string;
}
