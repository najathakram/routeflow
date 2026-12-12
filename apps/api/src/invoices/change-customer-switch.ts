import { ConflictException } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { API_ERROR_CODES } from "../common/api-error-codes";
import {
  clientSwitchMode,
  INVOICE_CHANGE_CUSTOMER_KEY,
  type ClientSwitchConfig,
} from "../billing/client-switch-mode";

/**
 * W-1954 A3: the ONE reader of the `invoice_change_customer` switch. Off refuses a tenant user's
 * `POST /invoices/:id/change-customer` (the invoice route and the order screen's reuse of it), and nothing else:
 * SUPER_ADMIN (support's fix path) and an exact Undo of the last move (`undoExempt`, judged by the move's own facts)
 * stay allowed. On is the default (see `clientSwitchMode`).
 */
export const CHANGE_CUSTOMER_OFF_MESSAGE =
  "Moving an invoice to another customer is turned off for this business. Ask support to move it.";

export function isChangeCustomerOn(
  featureConfig: ClientSwitchConfig,
  tenantId: string | null | undefined,
): Promise<boolean> {
  return clientSwitchMode(featureConfig, tenantId, INVOICE_CHANGE_CUSTOMER_KEY).then(
    (m) => m === "on",
  );
}

/**
 * `undoExempt` is true for a request that is an exact Undo. Called twice by `move()`: before any read with
 * `!!dto.undoOf` (a request naming no Undo can never be exempt), then once the move's own facts are read with
 * `!!facts.undoExempt` (a named Undo that does not exactly reverse the last move is a plain move). 409, nothing written.
 */
export async function assertChangeCustomerOn(
  featureConfig: ClientSwitchConfig,
  tenantId: string | null | undefined,
  user: { role?: string | null },
  undoExempt: boolean,
): Promise<void> {
  if (user.role === UserRole.SUPER_ADMIN || undoExempt) return;
  if (await isChangeCustomerOn(featureConfig, tenantId)) return;
  throw new ConflictException({
    code: API_ERROR_CODES.CHANGE_CUSTOMER_OFF,
    message: CHANGE_CUSTOMER_OFF_MESSAGE,
  });
}
