import { ConflictException } from "@nestjs/common";
import { CheckStatus } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import { API_ERROR_CODES } from "../common/api-error-codes";

/**
 * W-1556 (SA-1552): the ONE writer of `AdvancePayment.balance` after the advance is created. Every debit, credit and
 * reversal goes through here, pinned by `advance-balance-writers.pin.spec.ts`; no other file writes the column.
 *
 * Every write is a single conditional statement, never a read-then-write: Postgres takes the row lock and, at READ
 * COMMITTED, re-checks the WHERE on the row a concurrent writer just committed. So a reversal that commits while a
 * debit waits makes the debit match nothing (W-1556), and a debit that commits while a reversal waits makes the
 * reversal match nothing (W-1554). A write that matches nothing THROWS, so the caller's transaction rolls back with it;
 * never catch and continue. No in-process lock (the customer-level advisory lock in customers.service is unchanged).
 *
 * Every amount is rounded with `roundMoney` before it is written.
 */

/** The suffix a run reversal stamps on `reference`; a reversed advance takes no debit and no credit. */
export const REVERSED_SUFFIX = ":REVERSED";

/** B1613: the where that selects reversed advances (the database twin of `isReversedAdvance`). */
export const REVERSED_ADVANCE_WHERE = { reference: { endsWith: REVERSED_SUFFIX } } as const;

/**
 * B1613: the ONE live-use predicate, an InvoicePayment drawn from an advance (`method ADVANCE`) that is not VOID. The
 * check bounce voids exactly these and the frozen figure subtracts exactly these, so both read this constant.
 */
export const LIVE_ADVANCE_USE_WHERE = { method: "ADVANCE", status: { not: "VOID" } } as const;

/** Is this advance reversed (its reference carries the `:REVERSED` stamp)? The one in-memory test; a null reference is not. */
export function isReversedAdvance(advance: { reference?: string | null }): boolean {
  return (advance.reference ?? "").endsWith(REVERSED_SUFFIX);
}

/**
 * W-1473 (trail pick, plan-w1504): is this advance "Frozen: check returned"? Derived from DATA, never by parsing the
 * advance's note. True only when ALL hold:
 *   - the reference ends with :REVERSED (the advance is reversed);
 *   - the reference does not start with "RUN:" (a run reversal of door cash is not a bounce);
 *   - the source group has a row with checkStatus BOUNCED. The group is the paymentGroupId of the sourcePaymentId's
 *     row, or that row alone when it has no group (the same group the check bounce reads).
 * `db` must be tenant-scoped (`prisma.forTenant()` or a tx). Reads nothing unless the first two hold.
 */
export async function isFrozenByBouncedCheck(
  db: {
    invoicePayment: {
      findFirst: (args: any) => Promise<any>;
      findMany: (args: any) => Promise<any[]>;
    };
  },
  advance: { reference?: string | null; sourcePaymentId?: string | null },
): Promise<boolean> {
  if (!isReversedAdvance(advance) || (advance.reference ?? "").startsWith("RUN:")) return false;
  if (!advance.sourcePaymentId) return false;
  const source: { paymentGroupId: string | null; checkStatus: string | null } | null =
    await db.invoicePayment.findFirst({
      where: { id: advance.sourcePaymentId },
      select: { paymentGroupId: true, checkStatus: true },
    });
  if (!source) return false;
  const group: Array<{ checkStatus: string | null }> = source.paymentGroupId
    ? await db.invoicePayment.findMany({
        where: { paymentGroupId: source.paymentGroupId },
        select: { checkStatus: true },
      })
    : [source];
  return group.some((r) => r.checkStatus === CheckStatus.BOUNCED);
}

/** `reference` is nullable, so "not reversed" must keep a null reference. */
const NOT_REVERSED = {
  OR: [{ reference: null }, { NOT: REVERSED_ADVANCE_WHERE }],
} as const;

const changed = (advanceId: string) =>
  new ConflictException({
    code: API_ERROR_CODES.ADVANCE_BALANCE_CHANGED,
    message: `Advance ${advanceId} changed while this was being applied (it was reversed or drawn down). Nothing was applied; refresh and try again.`,
  });

const reversed = (advanceId: string) =>
  new ConflictException({
    code: API_ERROR_CODES.ADVANCE_REVERSED,
    message: `Advance ${advanceId} was reversed, so money cannot be returned to it. Nothing was changed.`,
  });

/**
 * Draw `amount` from an advance: only while it is not reversed and still holds at least `amount`. Throws a coded 409
 * (ADVANCE_BALANCE_CHANGED) otherwise, so the balance can never go below zero or land on a reversed advance.
 * Returns the rounded amount drawn.
 */
export async function debitAdvanceBalanceInTx(
  tx: any,
  advanceId: string,
  amount: number,
): Promise<number> {
  const amt = roundMoney(amount);
  const { count } = await tx.advancePayment.updateMany({
    where: { id: advanceId, balance: { gte: amt }, ...NOT_REVERSED },
    data: { balance: { decrement: amt } },
  });
  if (count !== 1) throw changed(advanceId);
  return amt;
}

/**
 * Return `amount` to an advance (an application voided, deleted or released): only while it is not reversed. With
 * `capAtAmount` the balance never rises above the advance's own amount (`LEAST(amount, balance + x)`, one statement).
 * `tenantId`, when known, scopes the capped write as defense in depth (credit-notes B406). Throws a coded 409
 * (ADVANCE_REVERSED) when nothing matched. Returns the rounded amount.
 */
export async function creditAdvanceBalanceInTx(
  tx: any,
  advanceId: string,
  amount: number,
  opts: { capAtAmount?: boolean; tenantId?: string | null } = {},
): Promise<number> {
  const amt = roundMoney(amount);
  let count: number;
  if (opts.capAtAmount) {
    const pattern = `%${REVERSED_SUFFIX}`;
    count = opts.tenantId
      ? await tx.$executeRaw`UPDATE "AdvancePayment" SET balance = LEAST(amount, balance + ${amt}) WHERE id = ${advanceId} AND "tenantId" = ${opts.tenantId} AND (reference IS NULL OR reference NOT LIKE ${pattern})`
      : await tx.$executeRaw`UPDATE "AdvancePayment" SET balance = LEAST(amount, balance + ${amt}) WHERE id = ${advanceId} AND (reference IS NULL OR reference NOT LIKE ${pattern})`;
  } else {
    ({ count } = await tx.advancePayment.updateMany({
      where: { id: advanceId, ...NOT_REVERSED },
      data: { balance: { increment: amt } },
    }));
  }
  if (count !== 1) throw reversed(advanceId);
  return amt;
}

/**
 * Reverse an untouched advance: zero its balance and stamp `:REVERSED`, only while balance and reference are still
 * what the caller read (W-1554). Returns the matched row count (0 or 1); the caller decides what a 0 means.
 */
export async function reverseAdvanceBalanceInTx(
  tx: any,
  read: { id: string; balance: unknown; reference: string | null },
): Promise<number> {
  const { count } = await tx.advancePayment.updateMany({
    where: { id: read.id, balance: read.balance, reference: read.reference },
    data: { balance: 0, reference: `${read.reference ?? ""}${REVERSED_SUFFIX}` }, // C3: a null reference stamps ":REVERSED"
  });
  return count;
}
