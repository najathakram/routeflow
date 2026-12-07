import { BadRequestException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";

/**
 * W-1850 F4: PATCH /invoices/:id (and its edit-preview) accept the create body's `customerId` and never write it, so a
 * different one used to answer 200 with the customer unchanged. A different id is now a coded 400 before anything is
 * read or written; an absent id, or the stored one echoed back (the composer sends it on every draft save), is a no-op.
 * Moving an invoice to another customer is its own command (`POST /invoices/:id/change-customer`).
 */
export function assertNoCustomerChangeInEdit(
  stored: { customerId: string },
  dto: { customerId?: string | null },
): void {
  if (dto.customerId == null || dto.customerId === stored.customerId) return;
  throw new BadRequestException({
    code: API_ERROR_CODES.INVOICE_CUSTOMER_CHANGE_NOT_IN_EDIT,
    message:
      "Saving cannot change the customer. Use Change customer on the invoice to move it to another customer.",
  });
}
