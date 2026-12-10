import type { WrittenOffDoor } from "./written-off-rule";
import {
  BadRequestException,
  ConflictException,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import { type AfterCommit, withAfterCommit } from "../common/after-commit";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { LockTimeoutError, LockUnavailableError, withAdvisoryLock } from "../common/db-locks";
import { retryOnTxConflict } from "../common/tx-retry";
import {
  LIVE_ADVANCE_USE_WHERE,
  isReversedAdvance,
  reverseAdvanceBalanceInTx,
} from "../customers/advance-balance-write";
import type { PrismaService } from "../prisma/prisma.service";
import { counterPay, type CounterPaymentScope, type TillUser } from "./counter-payment-guard";
import * as payAudit from "./payment-audit";

/**
 * W-1473 C3 (R-834 amendment 1, SA-1549 Q5-A "freeze credit and undo its uses when a check bounces"): what a check
 * bounce does beyond the clicked row. Only the CLICKED row bounces: `setCheckStatus` keeps its compare-and-swap, its NSF
 * fee line and its recompute, and every VOID stays per row (SA-1208 M1-02). This file adds, in the SAME transaction:
 *
 *  1. the advance kept from the check (A3): found through EVERY row id of the clicked row's group, whatever its status
 *     (a read only: the group's other rows are never written);
 *  2. its uses (ADVANCE rows, not VOID), voided newest first through `voidPaymentInTx` with reason SOURCE_BOUNCED, so the
 *     invoices they paid reopen; a use on a WRITTEN_OFF invoice is left in place and listed (A6);
 *  3. the freeze: the advance is reversed by the one reversal writer (balance 0, `:REVERSED`). Reversed IS frozen: no new
 *     state. The balance is reconciled against `amount - uses` and reported, never refused on (A4).
 *
 * Lock order (SA-893, the same as the advance apply): advisory order-merge on the customer around the transaction, then
 * every till scope's counter-close lock (A1), then every Invoice of the set FOR UPDATE in one id-sorted statement, then the
 * advance rows FOR UPDATE. The set is read under the advisory lock and re-read under the row locks; a changed set (a
 * writer that takes no customer lock) is a retryable 409.
 */

const log = new Logger("CheckBounce");

type Row = {
  id: string;
  invoiceId: string;
  /** The tender shape `counterPay.assertOpen` judges (method, status, checkStatus, group). */
  method: string;
  status: string;
  checkStatus: string | null;
  paymentGroupId: string | null;
  paidAt: Date | string | null;
  amount: unknown;
  invoice: { customerId: string; status: string };
};
const ROW_SELECT = {
  id: true,
  invoiceId: true,
  method: true,
  status: true,
  checkStatus: true,
  paymentGroupId: true,
  paidAt: true,
  amount: true,
  invoice: { select: { customerId: true, status: true } },
} as const;

/** The affected set of one bounce: ids only, so the unlocked read and the locked re-read compare as one string. */
export interface BounceSet {
  clickedId: string;
  customerId: string;
  advanceIds: string[];
  /** The live ADVANCE rows that spend those advances. */
  useIds: string[];
  /** The clicked row's invoice and every use's invoice, sorted. */
  invoiceIds: string[];
}

type Db = { invoicePayment: any; advancePayment: any };

/** Read the affected set of bouncing `paymentId` (unlocked, or under the locks for the re-read). Null: no such row. */
export async function readBounceSet(db: Db, paymentId: string): Promise<BounceSet | null> {
  const clicked: Row | null = await db.invoicePayment.findFirst({
    where: { id: paymentId },
    select: ROW_SELECT,
  });
  if (!clicked) return null;
  const group: Row[] = clicked.paymentGroupId
    ? await db.invoicePayment.findMany({
        where: { paymentGroupId: clicked.paymentGroupId },
        select: ROW_SELECT,
        orderBy: { id: "asc" },
      })
    : [clicked];
  const customers = new Set(group.map((r) => r.invoice.customerId));
  if (customers.size > 1)
    throw new BadRequestException(
      "This check's payment rows belong to more than one customer, so it cannot be bounced as one check.",
    );
  const advances: Array<{ id: string }> = await db.advancePayment.findMany({
    where: { sourcePaymentId: { in: group.map((r) => r.id) } },
    select: { id: true },
    orderBy: { id: "asc" },
  });
  const uses: Row[] = advances.length
    ? await db.invoicePayment.findMany({
        where: { advancePaymentId: { in: advances.map((a) => a.id) }, ...LIVE_ADVANCE_USE_WHERE },
        select: ROW_SELECT,
        orderBy: { id: "asc" },
      })
    : [];
  const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id).sort();
  return {
    clickedId: clicked.id,
    customerId: clicked.invoice.customerId,
    advanceIds: ids(advances),
    useIds: ids(uses),
    invoiceIds: [...new Set([clicked, ...uses].map((r) => r.invoiceId))].sort(),
  };
}

const sameSet = (a: BounceSet, b: BounceSet) => JSON.stringify(a) === JSON.stringify(b);

const setChanged = () =>
  new ConflictException({
    code: API_ERROR_CODES.ADVANCE_BALANCE_CHANGED,
    message: "The credit from this check changed. Try again.",
  });

/** A bounce's plan, read before the transaction: the set and the till scope of each of its invoices (A1). */
export interface BouncePlan {
  set: BounceSet;
  scopes: Map<string, CounterPaymentScope | null>;
}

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
  const set = await readBounceSet(prisma.forTenant(), paymentId);
  if (!set) return null;
  const scopes = new Map<string, CounterPaymentScope | null>();
  for (const id of set.invoiceIds) scopes.set(id, await counterPay.voidScope(prisma, id, by));
  return { set, scopes };
}

/**
 * `setCheckStatus`'s transaction opener. A BOUNCED transition takes the advisory order-merge lock on the check's customer
 * around the whole transaction (the apply path's lock, so a bounce and an apply of the same customer's advance run one after
 * the other) and reads its plan UNDER that lock: an apply that committed first is in the plan, one that starts later waits
 * (T5). The transaction runs under `retryOnTxConflict` (A8) and `withAfterCommit`. Any other status, or no such row: `fn`
 * runs with a null plan and no lock, as before.
 */
export async function runCheckStatusTx<T>(
  prisma: PrismaService,
  args: { paymentId: string; by: TillUser; status: string },
  fn: (tx: any, after: AfterCommit, plan: BouncePlan | null) => Promise<T>,
): Promise<T> {
  const run = (plan: BouncePlan | null) =>
    retryOnTxConflict(`check status ${args.paymentId}`, () =>
      withAfterCommit(prisma, (tx, after) => fn(tx, after, plan)),
    );
  const clicked =
    args.status === "BOUNCED"
      ? await prisma.forTenant().invoicePayment.findFirst({
          where: { id: args.paymentId },
          select: { invoice: { select: { customerId: true } } },
        })
      : null;
  if (!clicked) return run(null);
  try {
    const lock = await withAdvisoryLock(
      { family: "order-merge", key: clicked.invoice.customerId, mode: "wait", waitMs: 10_000 },
      async () => run(await planCheckBounce(prisma, args.paymentId, args.by, args.status)),
    );
    if (lock.acquired) return lock.value;
    throw new LockUnavailableError("order-merge lock not acquired");
  } catch (e) {
    if (e instanceof LockTimeoutError)
      throw new ConflictException({
        code: API_ERROR_CODES.WALLET_LOCK_BUSY,
        message:
          "Another payment against this customer's wallet is in progress. Try again in a moment.",
      });
    if (e instanceof LockUnavailableError)
      throw new ServiceUnavailableException({
        code: API_ERROR_CODES.LOCK_UNAVAILABLE,
        message: "Wallet lock unavailable — retry shortly.",
      });
    throw e;
  }
}

/** The till scopes of the plan, one per (tenant, register), sorted. */
export function distinctScopes(plan: BouncePlan): CounterPaymentScope[] {
  const byKey = new Map<string, CounterPaymentScope>();
  for (const s of plan.scopes.values()) if (s) byKey.set(`${s.tenantId}\u0000${s.registerKey}`, s);
  return [...byKey.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, s]) => s);
}

/**
 * The transaction's locks, in the house order: each counter-close lock, every Invoice of the set (one id-sorted
 * statement), the advance rows. Then the set is re-read; any difference is a retryable 409 (never lock more and loop).
 */
export async function lockCheckBounceInTx(tx: any, plan: BouncePlan): Promise<void> {
  for (const s of distinctScopes(plan)) await counterPay.lock(tx, s);
  const { invoiceIds, advanceIds } = plan.set;
  await tx.$executeRaw`SELECT id FROM "Invoice" WHERE id IN (${Prisma.join(invoiceIds)}) ORDER BY id FOR UPDATE`;
  if (advanceIds.length)
    await tx.$executeRaw`SELECT id FROM "AdvancePayment" WHERE id IN (${Prisma.join(advanceIds)}) ORDER BY id FOR UPDATE`;
  const again = await readBounceSet(tx, plan.set.clickedId);
  if (!again || !sameSet(again, plan.set)) throw setChanged();
}

export interface CheckBounceDeps {
  /** InvoicesService.voidPaymentInTx (payment-void-tx.ts): the one single-payment void. */
  voidPaymentInTx(
    tx: any,
    after: AfterCommit,
    invoiceId: string,
    paymentId: string,
    tz: string | null,
    why: payAudit.PaymentVoidWhy,
    door: WrittenOffDoor,
  ): Promise<unknown>;
}

export interface AdvanceFreeze {
  advanceId: string;
  /** Already reversed before this bounce: nothing undone, nothing written. */
  alreadyFrozen: boolean;
  /** `amount - Σ live uses` against the balance found (A4: reported, never refused on). */
  reconciled: boolean;
  expected: number;
  actual: number;
}

export interface CheckBounceResult {
  bouncedIds: string[];
  voidedUseIds: string[];
  /** Uses on a WRITTEN_OFF invoice: left in place (A6). */
  skippedUseIds: string[];
  advances: AdvanceFreeze[];
}

/**
 * Under `lockCheckBounceInTx`, after `setCheckStatus` has bounced the clicked row: undo the kept credit's uses and freeze
 * it. Any throw rolls back the whole bounce.
 */
export async function bounceCheckInTx(
  deps: CheckBounceDeps,
  tx: any,
  after: AfterCommit,
  plan: BouncePlan | null,
  ctx: { by: TillUser; now: Date; tz: string | null },
): Promise<CheckBounceResult | null> {
  if (!plan) return null;
  const scopeOf = (invoiceId: string) => plan.scopes.get(invoiceId) ?? null;
  const advances: AdvanceFreeze[] = [];
  const voidedUseIds: string[] = [];
  const skippedUseIds: string[] = [];
  for (const advanceId of plan.set.advanceIds) {
    const ap = await tx.advancePayment.findUnique({ where: { id: advanceId } });
    if (isReversedAdvance(ap)) {
      advances.push({ advanceId, alreadyFrozen: true, reconciled: true, expected: 0, actual: 0 });
      continue;
    }
    const uses: Row[] = await tx.invoicePayment.findMany({
      where: { advancePaymentId: advanceId, ...LIVE_ADVANCE_USE_WHERE },
      select: ROW_SELECT,
      orderBy: [{ paidAt: "desc" }, { id: "desc" }],
    });
    const expected = roundMoney(Number(ap.amount) - sumLive(uses));
    const actual = roundMoney(Number(ap.balance));
    const reconciled = expected === actual;
    if (!reconciled)
      log.warn(
        `check bounce: advance ${advanceId} balance does not reconcile to its live uses (payment ${plan.set.clickedId})`,
      );
    const why: payAudit.PaymentVoidWhy = {
      ...payAudit.staffVoid(ctx.by),
      reason: "SOURCE_BOUNCED",
    };
    for (const use of uses) {
      if (use.invoice.status === "WRITTEN_OFF") {
        skippedUseIds.push(use.id);
        continue;
      }
      await counterPay.assertOpen(tx, scopeOf(use.invoiceId), use);
      await deps.voidPaymentInTx(tx, after, use.invoiceId, use.id, ctx.tz, why, "bounce");
      voidedUseIds.push(use.id);
    }
    const now = await tx.advancePayment.findUnique({ where: { id: advanceId } });
    const count = await reverseAdvanceBalanceInTx(
      tx,
      { id: now.id, balance: now.balance, reference: now.reference },
      { refs: [{ type: "InvoicePayment", id: plan.set.clickedId }] },
    );
    if (count !== 1) throw setChanged();
    // W-1473 C3 trail: the freeze is noted on the advance itself, as the run reversal does. The note is appended to the
    // row as it is NOW (this tx holds the row lock since the write), never rebuilt from an earlier read. Who and when
    // are in the audit trail; readers derive "frozen" from data, never by parsing this line.
    const current = await tx.advancePayment.findUnique({
      where: { id: advanceId },
      select: { notes: true },
    });
    const line = `REVERSED ${ctx.now.toISOString()}: check bounced (payment ${plan.set.clickedId})`;
    await tx.advancePayment.update({
      where: { id: advanceId },
      data: { notes: current?.notes ? `${current.notes}\n${line}` : line },
    });
    advances.push({ advanceId, alreadyFrozen: false, reconciled, expected, actual });
  }
  return { bouncedIds: [plan.set.clickedId], voidedUseIds, skippedUseIds, advances };
}

/** Σ amount of live use rows (DRAFT and PENDING included: every live use debited the advance when it was applied). */
function sumLive(rows: Array<{ amount?: unknown }>): number {
  return rows.reduce((s, r) => roundMoney(s + Number(r.amount ?? 0)), 0);
}
