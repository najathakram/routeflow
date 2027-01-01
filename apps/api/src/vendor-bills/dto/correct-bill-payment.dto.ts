import {
  IsDateString,
  IsEnum,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  Max,
  MaxLength,
  ValidateIf,
} from "class-validator";
import { PaymentMethod } from "@prisma/client";
import { StripHtml } from "../../common/transforms/strip-html.transform";

const given = (_: unknown, value: unknown) => value !== undefined;

/** PATCH /vendor-bills/:id/payments/:paymentId (W-3629). What is left out stays as it is; a blank text empties the field. */
export class CorrectBillPaymentDto {
  /** All the money that left with this payment, the part kept as supplier credit included. The most the column holds. */
  @ValidateIf(given) @IsNumber() @IsPositive() @Max(99_999_999.99) amount?: number;
  @ValidateIf(given) @IsEnum(PaymentMethod) method?: PaymentMethod;
  @ValidateIf(given) @IsDateString() paidAt?: string;
  @IsOptional() @IsString() @MaxLength(2000) reference?: string;
  @IsOptional() @IsString() @MaxLength(2000) @StripHtml() notes?: string;
  /** Only for a bill that has no supplier: who holds the money above what the bill owes. */
  @IsOptional() @IsString() supplierId?: string;
}
