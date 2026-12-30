import { Logger } from "@nestjs/common";
import type { RecurringSaleRunKey } from "@routeflow/types"; // type only: the api never value-imports the package (L-261)
import { API_ERROR_CODES } from "../common/api-error-codes";

// A leaf module: the issue-sale door (orders) reads it without loading the run's own modules, which import orders.

/** REG-B106: RecurringInvoice.lastRunStatus after a good run (schema comment: "SUCCESS" | "FAILED"). */
export const RUN_STATUS_SUCCESS = "SUCCESS";
/** B1251: "already billed, not emailed"; pinned to `RUN_SEND_FAILED_PREFIX` by run-prefix-single-source.spec.ts. */
export const RUN_SEND_FAILED_ERROR = "The invoice was created but could not be emailed";
/** REG-B106: "already billed, the bookkeeping after it failed"; pinned to `RUN_UNFINALIZED_PREFIX` by the same spec. */
export const RUN_UNFINALIZED_ERROR = "The invoice was created but the run could not be finalized";

/**
 * The stored words for a run whose send failed. W-3664: when the email did go they say so, and carry the code the web
 * tells this run by (the draft still has to be issued).
 */
export function runSendFailure(invoiceId: string, err: any): string {
  const { code, message } = err?.response ?? {};
  const words =
    code === API_ERROR_CODES.INVOICE_SENT_STATUS_PENDING
      ? `${RUN_UNFINALIZED_ERROR} (invoice ${invoiceId}): ${code}: ${message}`
      : `${RUN_SEND_FAILED_ERROR} (invoice ${invoiceId}): ${code ?? err?.message ?? "unknown error"}`;
  return words.slice(0, 500);
}

/**
 * W-2609: issuing the draft a repeating run left clears that run's message. `saleKey` is the sale's stored key,
 * `recurring:{templateId}:{claim ms}`; the claim instant is the template's `lastRunAt`, so an older draft never clears a
 * newer run's message. RECURRING_SALE_DRAFT_KEPT stays. A failure is logged: the sale is already issued.
 */
export async function clearIssuedRunError(
  db: { recurringInvoice: { updateMany(args: object): PromiseLike<unknown> } },
  saleKey: string,
): Promise<void> {
  const run = /^recurring:([^:]+):(\d+)$/.exec(saleKey);
  if (!run) return;
  const [, templateId, claimedAt] = run;
  const unfinished: RecurringSaleRunKey[] = [
    "RECURRING_SALE_CREDIT",
    "RECURRING_SALE_RESTRICTED",
    "RECURRING_SALE_FAILED",
  ];
  try {
    await db.recurringInvoice.updateMany({
      where: {
        id: templateId,
        lastRunAt: new Date(Number(claimedAt)),
        OR: [
          { lastError: { in: unfinished } },
          { lastError: { startsWith: RUN_SEND_FAILED_ERROR } },
          { lastError: { startsWith: RUN_UNFINALIZED_ERROR } },
        ],
      },
      data: { lastRunStatus: RUN_STATUS_SUCCESS, lastError: null },
    });
  } catch (err) {
    new Logger("clearIssuedRunError").warn(
      `Template ${templateId}: the issued sale's run message was not cleared: ${String(err)}`,
    );
  }
}
