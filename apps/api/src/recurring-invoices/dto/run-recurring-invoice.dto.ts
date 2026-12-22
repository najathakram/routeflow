import { IsDateString, IsOptional } from "class-validator";
import { RestrictionAckDto } from "../../selling-restrictions/dto/restriction-ack.dto";

/**
 * Row 510: the optional body of POST /recurring-invoices/:id/run ("Run now"). After a 409 RESTRICTION_WARNING the
 * client resubmits with `{ restrictionOverrides, warningHash }`. A scheduled run has no body.
 */
export class RunRecurringInvoiceDto extends RestrictionAckDto {
  /**
   * W-2594: the `nextRunAt` the person pressing saw. When sent, only that period is billed: another stored date is a
   * 409 RECURRING_PERIOD_CHANGED. Not sent (an older client): the stored period is billed.
   */
  @IsOptional()
  @IsDateString()
  nextRunAt?: string;
}
