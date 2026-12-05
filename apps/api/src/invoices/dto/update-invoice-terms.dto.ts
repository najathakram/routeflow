import { IsDateString, IsOptional, IsString } from "class-validator";
import { IsPaymentTerm } from "../payment-terms";

/**
 * WP3: narrow post-issue correction of exactly these four fields — never
 * items/discount/shipping/deposit, which still require a credit note or a
 * DRAFT edit. See `InvoicesService.updateTerms` for the status gate
 * (blocks VOID/WRITTEN_OFF) and the recomputeStatus re-run this triggers.
 */
export class UpdateInvoiceTermsDto {
  @IsOptional() @IsDateString() dueDate?: string;
  /** W-1487 item 22: a preset, a custom "Net N" (1-365), or "" to clear. */
  @IsOptional() @IsPaymentTerm({ allowEmpty: true }) paymentTermsLabel?: string;
  @IsOptional() @IsString() referenceNumber?: string;
  @IsOptional() @IsString() subject?: string;
}
