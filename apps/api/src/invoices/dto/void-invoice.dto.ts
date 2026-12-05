import { IsOptional, IsString, MaxLength } from "class-validator";
import { AUDIT_REASON_MAX } from "../../audit/audit-event-registry";

/**
 * POST /invoices/:id/void (W-1504 PR-2, the R18 writer half). The body is optional: today's web sends none. The reason
 * is stored on the `invoice.voided` row; trimming and blank -> null are `writeAuditEvent`'s own job. It becomes required
 * only with the registry's R18 flip, its own deploy.
 */
export class VoidInvoiceDto {
  @IsOptional()
  @IsString()
  @MaxLength(AUDIT_REASON_MAX)
  reason?: string;
}
