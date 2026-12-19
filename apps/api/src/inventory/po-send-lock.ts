import {
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import {
  LockTimeoutError,
  LockUnavailableError,
  withAdvisoryLock,
  type LockMode,
} from "../common/db-locks";
import { LOCK_UNAVAILABLE_BODY } from "../common/lock-conflict.filter";

/**
 * B1549: one cross-replica lock per purchase order around everything that can change a DRAFT PO while its email is going out:
 * the send itself (status read -> PDF -> email -> flip to SENT), the cancel and the draft edit. A transaction cannot stay open
 * across SMTP, so the PO row lock cannot do this job. Order: po-send -> mailbox -> PO row -> Product rows; take it BEFORE any
 * transaction opens, and never inside `InventoryService.sendPurchaseOrder` (the email path calls that while holding it).
 * Lives in its own file so `inventory.service` can import it without a cycle through the send email service.
 *
 * `try` (the send) refuses at once when the PO is already being emailed; `wait` (cancel, edit) waits up to `waitMs`. Both end in
 * the coded 409 PO_SEND_IN_PROGRESS. A lost lock connection or a full pool is the coded 503 LOCK_UNAVAILABLE.
 */
/** W-2427: the 503 text when a purchase order's row stays held through every retry (cancel, a PO-linked bill). Web shows it as is. */
export const PO_BUSY_MESSAGE =
  "Someone else is updating this purchase order. Nothing was saved. Try again in a moment.";

const BUSY: Record<"send" | "cancel" | "edit", string> = {
  send: "This purchase order is already being emailed. Check back in a moment; you don't need to send it again.",
  cancel:
    "This purchase order is being emailed to the supplier right now. Wait a moment, then try Cancel again.",
  edit: "This purchase order is being emailed to the supplier right now. Wait a moment, then save again.",
};

export async function withPoSendLock<T>(
  tenantId: string | null | undefined,
  poId: string,
  action: keyof typeof BUSY,
  fn: () => Promise<T>,
): Promise<T> {
  // Never build a key from a missing tenant: it would share one lock across every business.
  if (!tenantId) throw new BadRequestException("A tenant context is required.");
  const busy = new ConflictException({
    code: API_ERROR_CODES.PO_SEND_IN_PROGRESS,
    message: BUSY[action],
  });
  const mode: LockMode = action === "send" ? "try" : "wait";
  try {
    const held = await withAdvisoryLock(
      { family: "po-send", key: `${tenantId}:${poId}`, mode, waitMs: 20_000 },
      fn,
    );
    if (!held.acquired) throw busy;
    return held.value;
  } catch (e) {
    if (e instanceof LockTimeoutError) throw busy;
    if (e instanceof LockUnavailableError)
      throw new ServiceUnavailableException(LOCK_UNAVAILABLE_BODY);
    throw e;
  }
}
