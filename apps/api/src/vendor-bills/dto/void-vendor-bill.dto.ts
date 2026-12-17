import { IsOptional, IsString, MaxLength } from "class-validator";
import { AUDIT_REASON_MAX } from "../../audit/audit-event-registry";

/**
 * POST /vendor-bills/:id/void (W-1504 PR-8a, the R18 writer half for bills). The body is optional: older clients send
 * none. The reason goes on the `supplier-bill.voided` row; trimming and blank -> null are `writeAuditEvent`'s own job.
 * It becomes required only with the registry's R18 flip, its own deploy.
 */
export class VoidVendorBillDto {
  @IsOptional()
  @IsString()
  @MaxLength(AUDIT_REASON_MAX)
  reason?: string;
}
