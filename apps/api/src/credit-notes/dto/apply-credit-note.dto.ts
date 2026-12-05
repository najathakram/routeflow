import { IsISO8601, IsNotEmpty, IsNumber, IsString, Min } from "class-validator";
import { IsOptionalNotNull } from "../../common/validators/optional-not-null";

/**
 * #2416: POST /credit-notes/:id/apply. Without a class, the global ValidationPipe had no metadata
 * and a missing invoiceId reached the service as undefined, which surfaced as a 500.
 */
export class ApplyCreditNoteDto {
  @IsString() @IsNotEmpty() invoiceId!: string;
  @IsOptionalNotNull() @IsNumber() @Min(0.01) amount?: number;
  /** IF-2c0: the invoice's updatedAt as the caller saw it; a mismatch under the lock is 409 INVOICE_STALE. */
  @IsOptionalNotNull() @IsISO8601() expectedInvoiceUpdatedAt?: string;
}

/** #2416: POST /credit-notes/:id/unapply, the same invoiceId guard. */
export class UnapplyCreditNoteDto {
  @IsString() @IsNotEmpty() invoiceId!: string;
}
