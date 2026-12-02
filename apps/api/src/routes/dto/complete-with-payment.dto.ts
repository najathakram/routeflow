import { PaymentMethod } from "@prisma/client";
import { IsIn, IsNumber, IsOptional, IsString, ValidateNested } from "class-validator";
import { Type } from "class-transformer";
import { CompleteStopDto } from "./complete-stop.dto";

/**
 * W-1474 R5: the methods a driver can collect at the door, checked before anything is written. CREDIT_NOTE and ADVANCE
 * debit a source balance and have their own actions; a driver never sends them with an amount ("Account" collects 0).
 */
export const DRIVER_PAYMENT_METHODS: readonly PaymentMethod[] = Object.values(PaymentMethod).filter(
  (m) => m !== PaymentMethod.CREDIT_NOTE && m !== PaymentMethod.ADVANCE,
);

export class StopPaymentDto {
  // The invoice is resolved SERVER-side from the delivered orders — clients no
  // longer send this (Order has no invoiceId scalar, so it was always undefined
  // and every at-door payment silently vanished). Kept optional for backward
  // compatibility; the server ignores it.
  @IsOptional() @IsString() invoiceId?: string;
  @IsNumber() amount: number;
  @IsIn(DRIVER_PAYMENT_METHODS, {
    message: `method must be one of ${DRIVER_PAYMENT_METHODS.join(", ")}`,
  })
  method: string;
}

/**
 * Phase 4 (W7b): promoted from the inline `@Body()` on
 * POST /route-runs/:id/stops/:stopId/complete-with-payment. Same POD capture as
 * CompleteStopDto plus the atomic payment (RF-005).
 */
export class CompleteWithPaymentDto extends CompleteStopDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => StopPaymentDto)
  payment?: StopPaymentDto;
}
