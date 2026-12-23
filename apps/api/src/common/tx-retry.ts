/**
 * SA-269: bounded retry for a SERIALIZABLE transaction whose body is idempotent.
 *
 * Postgres aborts one side of a serialization conflict (40001) or a deadlock (40P01). Prisma 7
 * surfaces either as P2034, or unwrapped as a `DriverAdapterError` of kind TransactionWriteConflict.
 * Re-running the WHOLE transaction takes a fresh snapshot, so a conflict that existed only because a
 * concurrent writer committed mid-transaction converges on the next attempt.
 *
 * Same house shape as REG-B108's MAX_SETTLE_ATTEMPTS loop (orders.service.ts changeStatus): 3
 * attempts, 100 ms then 300 ms backoff. Unlike that loop, any OTHER error propagates at once, and
 * exhausting the attempts propagates the last conflict: nothing is swallowed, the caller decides.
 */
import { HttpException, Logger, ServiceUnavailableException } from "@nestjs/common";
import { API_ERROR_CODES } from "./api-error-codes";

export const TX_CONFLICT_MAX_ATTEMPTS = 3;
/** 100 ms then 300 ms between attempts (exported so a caller with its own loop backs off the same way). */
export const TX_CONFLICT_BACKOFF_MS = [100, 300];
const logger = new Logger("tx-retry");
/** A tx budget at or above this is long enough that an expiry (P2028) is not retried (see `retryStockTx`). */
export const LONG_BUDGET_MS = 30_000;

/** The SQLSTATE / Prisma code in any shape Prisma 7 or `pg` reports it (raw query, adapter, pg). */
function errorState(err: any): unknown {
  return (
    err.meta?.driverAdapterError?.cause?.originalCode ??
    err.cause?.originalCode ??
    err.meta?.code ??
    err.code
  );
}

/** The conflict's SQLSTATE (40001 / 40P01) in any shape Prisma 7 or `pg` reports it, else null. */
export function txConflictState(err: any): string | null {
  // An HttpException is a validated rejection, never a conflict, whatever its text says (REG-B267-I).
  if (!err || err instanceof HttpException) return null;
  const state = errorState(err);
  if (state === "40001" || state === "40P01") return state;
  if (err.code === "P2034") return "P2034";
  if (err.name === "DriverAdapterError" && err.cause?.kind === "TransactionWriteConflict") {
    return "TransactionWriteConflict";
  }
  return null;
}

/**
 * The stock writers' retryable states: every {@link txConflictState} PLUS a lock wait that gave up
 * (55P03, the `SET LOCAL lock_timeout` of `lockProductsForStock`) and Prisma's interactive-tx
 * budget expiring while it waited (P2028). Stock-only: the shared `txConflictState` is not widened.
 */
export function stockTxRetryState(err: any): string | null {
  const conflict = txConflictState(err);
  if (conflict) return conflict;
  if (!err || err instanceof HttpException) return null;
  const state = errorState(err);
  if (state === "55P03" || state === "P2028") return state;
  return null;
}

/**
 * Runs `run` (one whole transaction), re-running it only on a write conflict, at most 3 times.
 * `retryable` decides which errors count (default {@link txConflictState}).
 */
export async function retryOnTxConflict<T>(
  label: string,
  run: () => Promise<T>,
  retryable: (err: any) => string | null = txConflictState,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (err) {
      const state = retryable(err);
      if (!state || attempt >= TX_CONFLICT_MAX_ATTEMPTS) throw err;
      logger.warn(
        `${label}: transaction conflict ${state}, retry ${attempt + 1}/${TX_CONFLICT_MAX_ATTEMPTS}`,
      );
      await new Promise((r) => setTimeout(r, TX_CONFLICT_BACKOFF_MS[attempt - 1] ?? 300));
    }
  }
}

/**
 * `retryOnTxConflict` for the credit-spend transactions: when the retries are EXHAUSTED the caller
 * gets a coded, retryable 503 (nothing was saved) instead of the raw P2034 that surfaced as an
 * uncoded 500. Any other error propagates untouched.
 */
export async function retryCreditTx<T>(label: string, run: () => Promise<T>): Promise<T> {
  try {
    return await retryOnTxConflict(label, run);
  } catch (err) {
    if (!txConflictState(err)) throw err;
    throw new ServiceUnavailableException({
      code: API_ERROR_CODES.LOCK_UNAVAILABLE,
      message: "Another change to these credits was in progress. Nothing was saved; please retry.",
    });
  }
}

/**
 * `retryOnTxConflict` for the route / run / stop transactions (completeStop, completeWithPayment, a
 * run's terminal status move): when the retries are EXHAUSTED the caller gets a coded, retryable 503
 * (nothing was saved) instead of the raw 40P01 / 40001 / P2034 that surfaced as an uncoded 500.
 * Any other error propagates untouched.
 */
export async function retryRouteTx<T>(label: string, run: () => Promise<T>): Promise<T> {
  try {
    return await retryOnTxConflict(label, run);
  } catch (err) {
    if (!txConflictState(err)) throw err;
    throw new ServiceUnavailableException({
      code: API_ERROR_CODES.LOCK_UNAVAILABLE,
      message: "Someone else is updating this route. Nothing was saved; please try again.",
    });
  }
}

/**
 * `retryOnTxConflict` for the stock-writer transactions (PO receive / edit, vendor-bill receive /
 * revert / void; SA-767 Nit 6): when the retries are EXHAUSTED the caller gets a coded, retryable
 * 503 (nothing was saved) instead of the raw 40P01 / 40001 / P2034 that surfaced as an uncoded 500.
 * `opts.busyMessage` replaces the 503 text for a caller whose user needs to hear what was busy (W-2427).
 * A lock wait that timed out (55P03) or a tx budget that expired (P2028) is retried the same way
 * (`stockTxRetryState`; SA-767 r-note 2 (c)). Any other error propagates untouched.
 * `opts.keepTrying` (W-2911) is asked once the 3 attempts are used, and true runs one more, after a short uneven
 * wait (10 to 50 ms) so the tries do not fall in step with the writer they lose to.
 */
export async function retryStockTx<T>(
  label: string,
  run: () => Promise<T>,
  opts?: { budgetMs?: number; busyMessage?: string; keepTrying?: () => boolean },
): Promise<T> {
  // A tx given a LONG budget (>= 30 s: a bulk delete, a count commit) that still expired is not a lock race the
  // 5 s lock timeout lost; re-running it would hold the caller for 3 x the budget. P2028 is not retried there.
  const retryable = (err: any) =>
    (opts?.budgetMs ?? 0) >= LONG_BUDGET_MS && errorState(err) === "P2028"
      ? null
      : stockTxRetryState(err);
  try {
    return await retryOnTxConflict(label, run, retryable);
  } catch (err) {
    let last = err;
    while (retryable(last) && opts?.keepTrying?.()) {
      await new Promise((r) => setTimeout(r, 10 + Math.random() * 40));
      try {
        return await run();
      } catch (again) {
        last = again;
      }
    }
    if (!retryable(last)) throw last;
    throw new ServiceUnavailableException({
      code: API_ERROR_CODES.LOCK_UNAVAILABLE,
      message:
        opts?.busyMessage ??
        "Another stock change was in progress. Nothing was saved; please retry.",
    });
  }
}
