import { IsOptional, IsString, MaxLength } from "class-validator";
import { AUDIT_REASON_MAX } from "../../audit/audit-event-registry";
import { RestrictionAckDto } from "../../selling-restrictions/dto/restriction-ack.dto";

/**
 * POST /invoices/:id/unvoid. The body is empty on the first call; after a 409 RESTRICTION_WARNING the client resends the
 * same (empty) request plus the acknowledgement (row 460: an unvoid is a new sale of the whole invoice, judged afresh).
 * W-1504 PR-2: an optional `reason` goes on the `invoice.unvoided` audit row.
 */
export class UnvoidInvoiceDto extends RestrictionAckDto {
  @IsOptional()
  @IsString()
  @MaxLength(AUDIT_REASON_MAX)
  reason?: string;
}
