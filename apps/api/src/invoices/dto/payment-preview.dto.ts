import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
} from "class-validator";
import { MAX_ALLOCATION_ROWS } from "@routeflow/pricing";

/** A typed amount the planner keeps as it is ("Set by you"). */
export class PaymentPinDto {
  @IsString() @IsNotEmpty() invoiceId: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) amount: number;
}

/** W-1503 A3: POST /invoices/payments/preview. Reads only: no lock, no write, no Idempotency-Key. */
export class PaymentPreviewDto {
  @IsString() @IsNotEmpty() customerId: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) totalAmount: number;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_ALLOCATION_ROWS)
  @ValidateNested({ each: true })
  @Type(() => PaymentPinDto)
  pinned?: PaymentPinDto[];
  /** Default true: the rest of the total fills the open invoices oldest first. */
  @IsOptional() @IsBoolean() fillRest?: boolean;
  /** Absent: every open invoice of the customer. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_ALLOCATION_ROWS)
  @IsString({ each: true })
  scopeInvoiceIds?: string[];
  /** W-2139: a server "first invoice": paid first, the rest oldest first. Not in the request hash. */
  @IsOptional()
  @IsString()
  firstInvoiceId?: string;
}
