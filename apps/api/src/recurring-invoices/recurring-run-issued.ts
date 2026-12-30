import { Logger } from "@nestjs/common";
import type { RecurringSaleRunKey } from "@routeflow/types"; // type only: the api never value-imports the package (L-261)

// A leaf module: the issue-sale door (orders) reads it without loading the run's own modules, which import orders.

/** REG-B106: RecurringInvoice.lastRunStatus after a good run (schema comment: "SUCCESS" | "FAILED"). */
export const RUN_STATUS_SUCCESS = "SUCCESS";
/** B1251: "already billed, not emailed"; pinned to `RUN_SEND_FAILED_PREFIX` by run-prefix-single-source.spec.ts. */
export const RUN_SEND_FAILED_ERROR = "The invoice was created but could not be emailed";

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
    "RECURRING_SALE_UNCHECKED",
  ];
  try {
    await db.recurringInvoice.updateMany({
      where: {
        id: templateId,
        lastRunAt: new Date(Number(claimedAt)),
        OR: [
          { lastError: { in: unfinished } },
          { lastError: { startsWith: RUN_SEND_FAILED_ERROR } },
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
