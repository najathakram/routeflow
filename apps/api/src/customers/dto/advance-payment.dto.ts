import {
  IsBoolean,
  IsDateString,
  IsEnum,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  IsUUID,
  MaxLength,
  Min,
} from "class-validator";
import { PaymentMethod } from "@prisma/client";
import { IsOptionalNotNull } from "../../common/validators/optional-not-null";

/** B769: the endpoint took `dto: any` — no validation at all on a money-writing field. */
export class CreateAdvancePaymentDto {
  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  amount: number;

  @IsEnum(PaymentMethod)
  method: PaymentMethod;

  @IsOptional() @IsString() reference?: string;
  /** W-1474 R2: a CHECK's number; it is the reference (payment-check-fields.ts). An advance has no check columns. */
  @IsOptional() @IsString() @MaxLength(64) checkNumber?: string;
  @IsOptional() @IsString() notes?: string;
  @IsOptional() @IsDateString() receivedAt?: string;
  /** Row 498: staff resend of a flagged duplicate reference (ignored for a non-staff role). */
  @IsOptional() @IsBoolean() recordAnyway?: boolean;
}

/** B769: the endpoint took `dto: any` — no validation at all on a money-writing field. */
export class ApplyAdvancePaymentDto {
  @IsUUID() invoiceId: string;

  @IsOptionalNotNull()
  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  amount?: number;

  /**
   * W-1491 P3 (D11): the invoice balance the screen showed. Optional only because the paused mobile client does not
   * send it (LATER L9 makes it required); when present, a changed balance is 409 ALLOCATION_BALANCE_CHANGED.
   */
  @IsOptionalNotNull()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  seenBalance?: number;
}
