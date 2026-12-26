import { IsBoolean, IsIn, IsNumber, IsOptional, Min } from "class-validator";
import { IsOptionalNotNull } from "../../common/validators/optional-not-null";
import { REFUND_TENDERS, type RefundTender } from "../inline-return-refund";

export const REFUND_METHODS = ["CREDIT_NOTE", "EXTERNAL_REFUND"] as const;
export type RefundMethod = (typeof REFUND_METHODS)[number];

export class ProcessRefundDto {
  /**
   * CREDIT_NOTE (default) mints store credit for the customer — today's only behavior.
   * EXTERNAL_REFUND records that money was returned outside RouteFlow and mints nothing.
   */
  @IsOptional()
  @IsIn(REFUND_METHODS)
  method?: RefundMethod;

  /**
   * SA-740r2: how a recorded refund (EXTERNAL_REFUND) was paid out: CASH | CARD | CHECK, stored in `Return.refundTender`
   * (CARD is CREDIT_CARD). OPTIONAL until the mobile build that sends it is the minimum: omitted stores null (the day's
   * `tenderKnown` stays false). A tender with method CREDIT_NOTE (store credit has none) is a 400.
   */
  @IsOptional()
  @IsIn(REFUND_TENDERS)
  tender?: RefundTender;

  /** W-3198: the amount the person confirmed after a 409 REFUND_AMOUNT_CHANGED. A different figure is answered with that 409. */
  @IsOptionalNotNull() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) expectedAmount?: number;

  /**
   * Deprecated and ignored. The endpoint never read a body, so the deployed web bundle sends
   * { restock } here; with forbidNonWhitelisted active, omitting this field would 400 every
   * in-flight client. Restocking is decided at receive() time. Remove after the old bundle ages out.
   */
  @IsOptional()
  @IsBoolean()
  restock?: boolean;
}
