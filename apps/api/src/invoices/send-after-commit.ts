import { HttpException, InternalServerErrorException, Logger } from "@nestjs/common";
import type { SavedWithoutInvoice } from "@routeflow/types";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { INVOICE_NUMBER_CONFLICT } from "./split-invoice-retry";

const logger = new Logger("SendAfterCommit");

/** What the caller already committed before the send step ran. */
export interface KeptDraft {
  invoiceId: string;
  /** Set on the sale path, where the order was committed too. */
  orderId?: string | null;
}

/**
 * Row 466 ("the record lies"): create-and-send commits the draft FIRST, then sends. Any error the
 * send step throws after that commit left the client believing nothing was created, and a retry
 * made a duplicate. This stamps `invoiceId` (and `orderId` on the sale path) onto the error body so
 * every client can open the kept draft, whatever the failure was.
 *
 * - An HttpException keeps its class, status, code and message; only `invoiceId` is merged into its
 *   body.
 * - Anything else becomes a coded 500 (`INVOICE_SEND_AFTER_CREATE_FAILED`) with the original as its
 *   `cause` and in the server log, so Sentry still sees it. The raw message never reaches the body.
 * - The error is always rethrown; this never swallows.
 */
/** Merge `extra` into an HttpException's body in place, so it keeps its class, status and code. */
function mergeIntoBody(err: HttpException, extra: Record<string, unknown>): HttpException {
  const body = err.getResponse();
  const merged =
    typeof body === "string"
      ? { statusCode: err.getStatus(), message: body, ...extra }
      : { ...body, ...extra };
  (err as unknown as { response: unknown }).response = merged;
  return err;
}

export function withKeptDraft(err: unknown, kept: KeptDraft): HttpException {
  const extra = {
    invoiceId: kept.invoiceId,
    ...(kept.orderId ? { orderId: kept.orderId } : {}),
  };
  if (err instanceof HttpException) return mergeIntoBody(err, extra);
  logger.error(
    `send failed after invoice ${kept.invoiceId} was committed: ${
      err instanceof Error ? (err.stack ?? err.message) : String(err)
    }`,
  );
  return new InternalServerErrorException(
    {
      code: API_ERROR_CODES.INVOICE_SEND_AFTER_CREATE_FAILED,
      message: "The invoice was saved as a draft, but it could not be sent. Open it to send it.",
      ...extra,
    },
    { cause: err },
  );
}

/** Run the post-commit send step; any failure carries the kept draft's id. */
export async function sendAfterCommit<T>(kept: KeptDraft, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    throw withKeptDraft(err, kept);
  }
}

/**
 * `invoices.send(invoiceId, ...opts)` for a caller that has just committed the invoice (and its
 * order): a failure carries both ids. A one-line call site for OrdersService, which is at its size cap.
 */
export function sendCommitted<A extends unknown[], T>(
  invoices: { send(id: string, ...opts: A): Promise<T> },
  invoiceId: string,
  orderId: string,
  ...opts: A
): Promise<T> {
  return sendAfterCommit({ invoiceId, orderId }, () => invoices.send(invoiceId, ...opts));
}

/** What createSale had committed when a later step failed. */
export interface KeptOrder {
  /** What the api found when it looked for the order's invoice; none given claims nothing. */
  fact?: SavedWithoutInvoice;
  /** A draft invoice the order already had (the invoice-first finalize), so no invoice is "missing". */
  draftId?: string;
}

/** W-2934: the step was cut off (busy, timeout, number race), as opposed to a refusal that says what to fix. */
export function isCutOff(err: unknown): boolean {
  if (!(err instanceof HttpException)) return true;
  return err.getStatus() === 503 || err.message === INVOICE_NUMBER_CONFLICT;
}

const unchecked = (orderId: string): SavedWithoutInvoice => ({
  saved: { orderId, orderNumber: null },
  missing: "unchecked",
});

/**
 * Row 466 (sale path): createSale commits the ORDER first, then builds its invoice. When a later step
 * throws, the error carries `orderId` so the client opens the order instead of retrying into a
 * duplicate sale. A refusal keeps its class, status, code and message (and any `invoiceId` it already
 * carries). W-2934: a CUT-OFF step keeps its status (and its code, when it has one) but says the order
 * is saved and what was found of its invoice, never "nothing was saved"; a non-HTTP error is a coded
 * 500, `cause` kept and logged.
 */
export function withKeptOrder(
  err: unknown,
  orderId: string,
  kept: KeptOrder = {},
  step = "invoice",
): HttpException {
  const why = err instanceof Error ? (err.stack ?? err.message) : String(err);
  logger.error(`${step} step failed after order ${orderId} was committed: ${why}`);
  if (err instanceof HttpException) {
    const body = err.getResponse() as { invoiceId?: unknown };
    if (body.invoiceId || !isCutOff(err)) return mergeIntoBody(err, { orderId });
  }
  if (kept.draftId) {
    const draft = withKeptDraft(new Error(why), { invoiceId: kept.draftId, orderId });
    return err instanceof HttpException
      ? mergeIntoBody(err, draft.getResponse() as Record<string, unknown>)
      : draft;
  }
  const fact = kept.fact ?? unchecked(orderId);
  if (!(err instanceof HttpException)) return saleInvoiceFailed(orderId, err, fact);
  if ((err.getResponse() as { code?: unknown }).code)
    return mergeIntoBody(err, { orderId, ...fact });
  const failed = saleInvoiceFailed(orderId, err, fact).getResponse() as object;
  return mergeIntoBody(err, { ...failed });
}

/** The coded 500 for "the order exists, its invoice does not". */
export function saleInvoiceFailed(
  orderId: string,
  cause?: unknown,
  fact: SavedWithoutInvoice = unchecked(orderId),
): InternalServerErrorException {
  return new InternalServerErrorException(
    {
      code: API_ERROR_CODES.SALE_INVOICE_CREATE_FAILED,
      message:
        "The order was created but its invoice could not be generated. Open the order and use “Generate Invoice”.",
      orderId,
      ...fact,
    },
    cause === undefined ? undefined : { cause },
  );
}
