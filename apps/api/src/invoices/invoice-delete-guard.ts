import { BadRequestException, ConflictException } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import { API_ERROR_CODES } from "../common/api-error-codes";

/**
 * W-1504 PR-6 R15 (owner Q-A): only a DRAFT invoice is deleted. An issued one (anything past DRAFT, VOID included) is
 * voided, so the record stays with its reason: 409 INVOICE_ISSUED_USE_VOID. It runs AFTER `deleteInvoice`'s specific
 * refusals (cash refund, unspent credit, write-off history), so they keep their own answer, and BEFORE the payment-history
 * 400, so a paid invoice gets this 409. A DRAFT that still carries a payment row (a VOID row counts) is the 400.
 */
export function assertInvoiceDeletable(inv: {
  status: string;
  payments: readonly unknown[];
}): void {
  if (inv.status !== InvoiceStatus.DRAFT)
    throw new ConflictException({
      code: API_ERROR_CODES.INVOICE_ISSUED_USE_VOID,
      message:
        inv.status === InvoiceStatus.VOID
          ? "This invoice is void and is kept for the record, so it can't be deleted."
          : "This invoice has been issued, so it can't be deleted. Void it instead.",
    });
  if (inv.payments.length > 0) {
    // W-1503 H-3 R1 (Amendment 1): VOID rows count. A voided payment is an audit record and its FK is RESTRICT.
    throw new BadRequestException(
      "This invoice has payment history (voided payments count), so it can't be deleted. Void the invoice instead; void any live payment on it first.",
    );
  }
}
