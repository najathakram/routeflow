import { type AfterCommit, withAfterCommit } from "../common/after-commit";
import { retryOnTxConflict } from "../common/tx-retry";
import type { PrismaService } from "../prisma/prisma.service";
import type { TillUser } from "./counter-payment-guard";
import {
  KEPT_CREDIT_TX_BUDGET_MS,
  planKeptCredit,
  undoKeptCreditInTx,
  withKeptCreditLock,
  type KeptCreditDeps,
  type KeptCreditPlan,
  type KeptCreditUndoResult,
} from "./kept-credit-undo";

/**
 * W-1473 C3 (R-834 amendment 1, SA-1549 Q5-A "freeze credit and undo its uses when a check bounces"): what a check
 * bounce does beyond the clicked row. Only the CLICKED row bounces: `setCheckStatus` keeps its compare-and-swap, its NSF
 * fee line and its recompute, and every VOID stays per row (SA-1208 M1-02). The undo itself (the kept credit's uses
 * voided newest first, the credit reversed) lives in `kept-credit-undo.ts` since W-1899, where a staff void of money
 * that never arrived runs it too; this file keeps the bounce's trigger (a BOUNCED transition) and its transaction opener.
 * A bounce is never refused by the undo's staff-void limits (a bank fact stands): an unreconciled balance is only logged.
 */

/** A bounce's plan: the kept-credit plan of the clicked check. */
export type BouncePlan = KeptCreditPlan;

/**
 * Read the plan of a BOUNCED transition before the transaction. Every till invoice of the set is judged as the clicked one
 * is today (VOID_SALE on the signed-in user). Null for any other status, or when the row does not exist (`setCheckStatus`
 * then refuses it as today).
 */
export async function planCheckBounce(
  prisma: PrismaService,
  paymentId: string,
  by: TillUser,
  status: string,
): Promise<BouncePlan | null> {
  if (status !== "BOUNCED") return null;
  return planKeptCredit(prisma, paymentId, by);
}

/**
 * `setCheckStatus`'s transaction opener. A BOUNCED transition takes the advisory order-merge lock on the check's customer
 * around the whole transaction (the apply path's lock, so a bounce and an apply of the same customer's advance run one after
 * the other) and reads its plan UNDER that lock: an apply that committed first is in the plan, one that starts later waits
 * (T5). The transaction runs under `retryOnTxConflict` (A8) and `withAfterCommit` with the kept-credit budget. Any other
 * status, or no such row: `fn` runs with a null plan and no lock, as before.
 */
export async function runCheckStatusTx<T>(
  prisma: PrismaService,
  args: { paymentId: string; by: TillUser; status: string },
  fn: (tx: any, after: AfterCommit, plan: BouncePlan | null) => Promise<T>,
): Promise<T> {
  const run = (plan: BouncePlan | null) =>
    retryOnTxConflict(`check status ${args.paymentId}`, () =>
      withAfterCommit(prisma, (tx, after) => fn(tx, after, plan), {
        timeout: KEPT_CREDIT_TX_BUDGET_MS,
      }),
    );
  const clicked =
    args.status === "BOUNCED"
      ? await prisma.forTenant().invoicePayment.findFirst({
          where: { id: args.paymentId },
          select: { invoice: { select: { customerId: true } } },
        })
      : null;
  if (!clicked) return run(null);
  return withKeptCreditLock(clicked.invoice.customerId, async () =>
    run(await planCheckBounce(prisma, args.paymentId, args.by, args.status)),
  );
}

export type CheckBounceDeps = KeptCreditDeps;

export interface CheckBounceResult extends KeptCreditUndoResult {
  bouncedIds: string[];
}

/**
 * Under `lockKeptCreditInTx`, after `setCheckStatus` has bounced the clicked row: undo the kept credit's uses and freeze
 * it (the module's undo, reason SOURCE_BOUNCED). Any throw rolls back the whole bounce.
 */
export async function bounceCheckInTx(
  deps: CheckBounceDeps,
  tx: any,
  after: AfterCommit,
  plan: BouncePlan | null,
  ctx: { by: TillUser; now: Date; tz: string | null },
): Promise<CheckBounceResult | null> {
  const undone = await undoKeptCreditInTx(deps, tx, after, plan, {
    ...ctx,
    reason: "SOURCE_BOUNCED",
    door: "bounce",
    note: "check bounced",
  });
  return undone && plan ? { bouncedIds: [plan.set.clickedId], ...undone } : null;
}
