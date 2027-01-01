import {
  BadRequestException,
  ConflictException,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import type {
  PaidBackCredit,
  PaymentVoidImpact,
  PaymentVoidImpactLeg,
  PaymentVoidImpactUse,
} from "@routeflow/types";
import type { AfterCommit } from "../common/after-commit";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { LockTimeoutError, LockUnavailableError, withAdvisoryLock } from "../common/db-locks";
import {
  LIVE_ADVANCE_USE_WHERE,
  isReversedAdvance,
  reverseAdvanceBalanceInTx,
} from "../customers/advance-balance-write";
import type { PrismaService } from "../prisma/prisma.service";
import {
  paidRefundIdsOfAdvances,
  paidRefundsOfAdvances,
  payoutTotal,
  type PaidBackRefund,
} from "../refunds/refund-reader";
import { counterPay, type CounterPaymentScope, type TillUser } from "./counter-payment-guard";
import { BILLABLE_CUSTOMER_SELECT, isBillableCustomer } from "./invoice-customer-move";
import * as payAudit from "./payment-audit";
import type { WrittenOffDoor } from "./written-off-rule";

/**
 * W-1473 C3 (R-834 amendment 1, SA-1549 Q5-A "freeze credit and undo its uses when a check bounces"), moved here by W-1899
 * so a staff void of money that never arrived runs the SAME undo (panel decision 2026-12-10, D1). What it does beyond the
 * clicked row, in the SAME transaction as the clicked row's own change:
 *
 *  1. the advance kept from the receipt (A3): found through EVERY row id of the clicked row's group, whatever its status
 *     (a read only: the group's other rows are never written);
 *  2. its uses (ADVANCE rows, not VOID), voided newest first through `voidPaymentInTx` with the caller's reason
 *     (SOURCE_BOUNCED or SOURCE_VOIDED), so the invoices they paid reopen; a use on a WRITTEN_OFF invoice is left in place
 *     and listed (A6);
 *  3. the freeze: the advance is reversed by the one reversal writer (balance 0, `:REVERSED`). Reversed IS frozen: no new
 *     state. The balance is reconciled against `amount - uses - paid refunds`: a bounce reports it and goes on (a bank fact
 *     stands, A4); a staff void refuses first (the caller reads `readKeptCreditFacts`, KEPT_CREDIT_UNRECONCILED);
 *  4. the charge (W-3415): what was paid back out of that credit is owed again, on its own invoice
 *     (`kept-credit-paid-out.ts`). A customer who can't be billed gets none and the amount is reported.
 *
 * Lock order (SA-893, the same as the advance apply): advisory order-merge on the customer around the transaction, then
 * every till scope's counter-close lock (A1), then every Invoice of the set FOR UPDATE in one id-sorted statement, then the
 * advance rows FOR UPDATE. The set is read under the advisory lock and re-read under the row locks; a changed set (a
 * writer that takes no customer lock) is a retryable 409. The callers: `check-bounce.ts` (a BOUNCED transition) and
 * `invoice-payments.ts` (`runStaffVoid`, every staff void opener).
 */

const log = new Logger("KeptCreditUndo");

/** One transaction budget for a kept-credit undo: one `voidPaymentInTx` per use outgrows Prisma's 5 s default. */
export const KEPT_CREDIT_TX_BUDGET_MS = 15_000;
/**
 * The most uses a staff void undoes in one step (a bounce is never refused by it). Measured on the local lane as the
 * largest count that commits in half of `KEPT_CREDIT_TX_BUDGET_MS` (see the PR); a set-wise batch undo is a later row.
 */
export const KEPT_CREDIT_UNDO_MAX_USES = 100;

/**
 * W-1899 (panel red team 1): every place that DEBITS an advance (spends credit) is a spend this module's set reader
 * knows: its uses are ADVANCE rows (`LIVE_ADVANCE_USE_WHERE`), found and undone here. A debit site that writes no such
 * row (a cash refund of kept credit, SA-1552) would let credit leave without the undo seeing it, so
 * `advance-balance-writers.pin.spec.ts` fails when a debit caller appears that is not listed, and that PR teaches
 * `readKeptCreditSet` its refund rows first. Format: file#function.
 */
export const KEPT_CREDIT_SPEND_SITES = [
  "customers/customers.service.ts#applyAdvancePaymentToInvoiceLocked",
  "invoices/own-credit.ts#useOwnCreditInTx",
  "refunds/refund-writer.ts#payOutInTx",
  "returns/cash-on-older-invoice.ts#payFromOlderInvoiceInTx",
] as const;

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
  invoice: { customerId: string; tenantId: string; status: string };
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
  invoice: { select: { customerId: true, tenantId: true, status: true } },
} as const;

/** The affected set of one undo: ids only, so the unlocked read and the locked re-read compare as one string. */
export interface KeptCreditSet {
  /** The root: a payment row, or (with `advanceRoot`) the advance itself (W-1649: a check kept whole has no row). */
  clickedId: string;
  advanceRoot?: boolean;
  customerId: string;
  advanceIds: string[];
  /** The live ADVANCE rows that spend those advances. */
  useIds: string[];
  /** The PAID refunds of those advances (SA-1552: a cash payout of kept credit), so a landing refund changes the set. */
  refundIds: string[];
  /** The clicked row's invoice and every use's invoice, sorted. */
  invoiceIds: string[];
}

type Db = { invoicePayment: any; advancePayment: any };

/**
 * Read the affected set of a payment row (a string, or `{ paymentId }`) or of an advance with no source row
 * (`{ advanceId }`), unlocked or under the locks for the re-read. Null: no such row.
 */
export async function readKeptCreditSet(
  db: Db,
  root: string | { paymentId: string } | { advanceId: string },
): Promise<KeptCreditSet | null> {
  if (typeof root === "object" && "advanceId" in root) {
    const advance: { id: string; customerId: string; tenantId: string } | null =
      await db.advancePayment.findFirst({
        where: { id: root.advanceId },
        select: { id: true, customerId: true, tenantId: true },
      });
    if (!advance) return null;
    const uses: Row[] = await db.invoicePayment.findMany({
      where: { advancePaymentId: advance.id, ...LIVE_ADVANCE_USE_WHERE },
      select: ROW_SELECT,
      orderBy: { id: "asc" },
    });
    return {
      clickedId: advance.id,
      advanceRoot: true,
      customerId: advance.customerId,
      advanceIds: [advance.id],
      useIds: uses.map((r) => r.id).sort(),
      refundIds: await paidRefundIdsOfAdvances(db, advance.tenantId, [advance.id]),
      invoiceIds: [...new Set(uses.map((r) => r.invoiceId))].sort(),
    };
  }
  const paymentId = typeof root === "string" ? root : root.paymentId;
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
      "This payment's rows belong to more than one customer, so its kept credit cannot be undone as one receipt.",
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
    refundIds: await paidRefundIdsOfAdvances(
      db,
      clicked.invoice.tenantId,
      advances.map((a) => a.id),
    ),
    invoiceIds: [...new Set([clicked, ...uses].map((r) => r.invoiceId))].sort(),
  };
}

const sameSet = (a: KeptCreditSet, b: KeptCreditSet) => JSON.stringify(a) === JSON.stringify(b);

const setChanged = () =>
  new ConflictException({
    code: API_ERROR_CODES.ADVANCE_BALANCE_CHANGED,
    message: "The credit from this payment changed. Try again.",
  });

/** An undo's plan, read before the transaction: the set and the till scope of each of its invoices (A1). */
export interface KeptCreditPlan {
  set: KeptCreditSet;
  scopes: Map<string, CounterPaymentScope | null>;
}

/** The customer of a payment row on `invoiceId` (the lock key of the undo), or null when there is no such row. */
export async function customerOfPayment(
  db: Pick<Db, "invoicePayment">,
  invoiceId: string,
  paymentId: string,
): Promise<string | null> {
  const row = await db.invoicePayment.findFirst({
    where: { id: paymentId, invoiceId },
    select: { invoice: { select: { customerId: true } } },
  });
  return row?.invoice.customerId ?? null;
}

/** Read the plan of `paymentId` before the transaction. Every till invoice of the set is judged as the clicked one is (VOID_SALE). */
export async function planKeptCredit(
  prisma: PrismaService,
  paymentId: string,
  by: TillUser,
): Promise<KeptCreditPlan | null> {
  const set = await readKeptCreditSet(prisma.forTenant(), paymentId);
  return set ? planOfKeptCreditSet(prisma, set, by) : null;
}

/** The plan of a set already read (the advance-rooted bounce reads its own). */
export async function planOfKeptCreditSet(
  prisma: PrismaService,
  set: KeptCreditSet,
  by: TillUser,
): Promise<KeptCreditPlan> {
  const scopes = new Map<string, CounterPaymentScope | null>();
  for (const id of set.invoiceIds) scopes.set(id, await counterPay.voidScope(prisma, id, by));
  return { set, scopes };
}

/**
 * Run `fn` under the advisory order-merge lock on `customerId` (the advance apply's lock, so an undo and an apply of the
 * same customer's advance run one after the other; no second lock). A lock that times out is the coded 409, one that
 * cannot be had the coded 503.
 */
export async function withKeptCreditLock<T>(customerId: string, fn: () => Promise<T>): Promise<T> {
  try {
    const lock = await withAdvisoryLock(
      { family: "order-merge", key: customerId, mode: "wait", waitMs: 10_000 },
      fn,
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
export function distinctScopes(plan: KeptCreditPlan): CounterPaymentScope[] {
  const byKey = new Map<string, CounterPaymentScope>();
  for (const s of plan.scopes.values()) if (s) byKey.set(`${s.tenantId}\u0000${s.registerKey}`, s);
  return [...byKey.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, s]) => s);
}

/**
 * The transaction's locks, in the house order: each counter-close lock, every Invoice of the set (one id-sorted
 * statement), the advance rows. Then the set is re-read; any difference is a retryable 409 (never lock more and loop).
 */
export async function lockKeptCreditInTx(tx: any, plan: KeptCreditPlan): Promise<void> {
  for (const s of distinctScopes(plan)) await counterPay.lock(tx, s);
  const { invoiceIds, advanceIds } = plan.set;
  // An advance with no uses has no invoice to lock (and `Prisma.join([])` throws).
  if (invoiceIds.length)
    await tx.$executeRaw`SELECT id FROM "Invoice" WHERE id IN (${Prisma.join(invoiceIds)}) ORDER BY id FOR UPDATE`;
  if (advanceIds.length)
    await tx.$executeRaw`SELECT id FROM "AdvancePayment" WHERE id IN (${Prisma.join(advanceIds)}) ORDER BY id FOR UPDATE`;
  const again = await readKeptCreditSet(
    tx,
    plan.set.advanceRoot ? { advanceId: plan.set.clickedId } : plan.set.clickedId,
  );
  if (!again || !sameSet(again, plan.set)) throw setChanged();
}

/** Σ amount of live use rows (DRAFT and PENDING included: every live use debited the advance when it was applied). */
function sumLive(rows: Array<{ amount?: unknown }>): number {
  return rows.reduce((s, r) => roundMoney(s + Number(r.amount ?? 0)), 0);
}

/** The PAID refunds of these advances. The set (re-read under the locks) already knows whether there are any. */
async function paidRefundsIn(
  db: any,
  set: KeptCreditSet,
  advances: Array<{ id: string; tenantId: string }>,
): Promise<PaidBackRefund[]> {
  if (!set.refundIds.length || !advances.length) return [];
  return paidRefundsOfAdvances(
    db,
    advances[0].tenantId,
    advances.map((a) => a.id),
  );
}

/** `amount - Σ live uses - paid refunds` against the balance found: the one reconciliation, for the undo and the impact read. */
function reconcile(
  ap: { amount: unknown; balance: unknown },
  uses: Array<{ amount?: unknown }>,
  paidOut: number,
) {
  const expected = roundMoney(Number(ap.amount) - sumLive(uses) - paidOut);
  const actual = roundMoney(Number(ap.balance));
  return { expected, actual, reconciled: expected === actual };
}

export interface KeptCreditDeps {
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
  /** Bills what was paid back out of the credit (`kept-credit-paid-out.ts`); `rootId` is the clicked payment or advance. */
  billPaidBackInTx(
    tx: any,
    after: AfterCommit,
    of: { tenantId: string; customerId: string; rootId: string; refunds: PaidBackRefund[] },
  ): Promise<PaidBackCredit>;
}

export interface AdvanceFreeze {
  advanceId: string;
  /** Already reversed before this undo: nothing undone, nothing written. */
  alreadyFrozen: boolean;
  /** `amount - Σ live uses - paid refunds` against the balance found (A4: reported; a staff void refused it first). */
  reconciled: boolean;
  expected: number;
  actual: number;
}

export interface KeptCreditUndoResult {
  voidedUseIds: string[];
  /** Uses on a WRITTEN_OFF invoice: left in place (A6). */
  skippedUseIds: string[];
  advances: AdvanceFreeze[];
  /** What was paid back out of this credit and is owed again; absent when nothing was. */
  paidBack?: PaidBackCredit;
}

/** What the caller says about the undo: who, when, why, which door, and the words of the note line on the advance. */
export interface KeptCreditUndoCtx {
  by: TillUser;
  now: Date;
  tz: string | null;
  /** The reason every use is voided with. */
  reason: Extract<payAudit.PaymentVoidReason, "SOURCE_BOUNCED" | "SOURCE_VOIDED">;
  door: WrittenOffDoor;
  /** After `REVERSED <iso>: ` on the advance's note line: "check bounced", "payment voided as never received". */
  note: string;
}

/**
 * Under `lockKeptCreditInTx`, with the clicked row not yet written: undo the kept credit's uses and freeze it. Any throw
 * rolls back the whole transaction, the clicked row's own change included.
 */
export async function undoKeptCreditInTx(
  deps: KeptCreditDeps,
  tx: any,
  after: AfterCommit,
  plan: KeptCreditPlan | null,
  ctx: KeptCreditUndoCtx,
): Promise<KeptCreditUndoResult | null> {
  if (!plan) return null;
  const scopeOf = (invoiceId: string) => plan.scopes.get(invoiceId) ?? null;
  const advances: AdvanceFreeze[] = [];
  const voidedUseIds: string[] = [];
  const skippedUseIds: string[] = [];
  const paidBackRefunds: PaidBackRefund[] = [];
  let tenantId = "";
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
    const refunds = await paidRefundsIn(tx, plan.set, [ap]);
    const { expected, actual, reconciled } = reconcile(ap, uses, payoutTotal(refunds));
    paidBackRefunds.push(...refunds);
    tenantId = ap.tenantId;
    if (!reconciled)
      log.warn(
        `kept credit undo: advance ${advanceId} balance does not reconcile to its live uses and refunds (payment ${plan.set.clickedId})`,
      );
    const why: payAudit.PaymentVoidWhy = { ...payAudit.staffVoid(ctx.by), reason: ctx.reason };
    for (const use of uses) {
      if (use.invoice.status === "WRITTEN_OFF") {
        skippedUseIds.push(use.id);
        continue;
      }
      await counterPay.assertOpen(tx, scopeOf(use.invoiceId), use);
      await deps.voidPaymentInTx(tx, after, use.invoiceId, use.id, ctx.tz, why, ctx.door);
      voidedUseIds.push(use.id);
    }
    const now = await tx.advancePayment.findUnique({ where: { id: advanceId } });
    const count = await reverseAdvanceBalanceInTx(
      tx,
      { id: now.id, balance: now.balance, reference: now.reference },
      plan.set.advanceRoot
        ? {
            action: "customer-credit.bounced",
            refs: [
              { type: "AdvancePayment", id: advanceId },
              ...voidedUseIds.map((id) => ({ type: "InvoicePayment", id })),
            ],
          }
        : { refs: [{ type: "InvoicePayment", id: plan.set.clickedId }] },
    );
    if (count !== 1) throw setChanged();
    // W-1473 C3 trail: the freeze is noted on the advance itself, as the run reversal does. The note is appended to the
    // row as it is NOW (this tx holds the row lock since the write), never rebuilt from an earlier read. Who and when
    // are in the audit trail; readers derive "frozen" from data, never by parsing this line.
    const current = await tx.advancePayment.findUnique({
      where: { id: advanceId },
      select: { notes: true },
    });
    const line = `REVERSED ${ctx.now.toISOString()}: ${ctx.note} (${plan.set.advanceRoot ? "advance" : "payment"} ${plan.set.clickedId})`;
    await tx.advancePayment.update({
      where: { id: advanceId },
      data: { notes: current?.notes ? `${current.notes}\n${line}` : line },
    });
    advances.push({ advanceId, alreadyFrozen: false, reconciled, expected, actual });
  }
  if (!paidBackRefunds.length) return { voidedUseIds, skippedUseIds, advances };
  const paidBack = await deps.billPaidBackInTx(tx, after, {
    tenantId,
    customerId: plan.set.customerId,
    rootId: plan.set.clickedId,
    refunds: paidBackRefunds,
  });
  return { voidedUseIds, skippedUseIds, advances, paidBack };
}

/** The kept credit of one receipt as the database holds it now: advances, live uses, and the receipt's legs. */
export interface KeptCreditFacts {
  advances: Array<{
    id: string;
    amount: number;
    balance: number;
    reversed: boolean;
    uses: number;
    /** Σ its PAID refunds: the rows themselves, never what is left over (W-2330: a drifted balance is not a refund). */
    paidOut: number;
  }>;
  uses: PaymentVoidImpactUse[];
  legs: PaymentVoidImpactLeg[];
  reconciled: boolean;
  /** False when credit was paid back to a customer who can't be billed for it. */
  canBill: boolean;
}

/** One row of the impact read: the payment, its invoice and amount. */
const impactLeg = (r: any) => ({
  paymentId: r.id as string,
  invoiceId: r.invoiceId as string,
  invoiceNumber: (r.invoice?.invoiceNumber ?? null) as string | null,
  amount: roundMoney(Number(r.amount)),
});

/**
 * Read the facts of a set (unlocked for the impact read, under the locks for the void). Only advances that are not
 * reversed count as "kept"; a reversed one is listed so the caller can see it.
 */
export async function readKeptCreditFacts(db: any, set: KeptCreditSet): Promise<KeptCreditFacts> {
  const advances: any[] = set.advanceIds.length
    ? await db.advancePayment.findMany({
        where: { id: { in: set.advanceIds } },
        select: { id: true, tenantId: true, amount: true, balance: true, reference: true },
        orderBy: { id: "asc" },
      })
    : [];
  const refunds = await paidRefundsIn(db, set, advances);
  const canBill =
    !refunds.length ||
    isBillableCustomer(
      await db.customer.findFirst({
        where: { id: set.customerId },
        select: BILLABLE_CUSTOMER_SELECT,
      }),
    );
  const live: any[] = set.useIds.length
    ? await db.invoicePayment.findMany({
        where: { id: { in: set.useIds } },
        select: {
          id: true,
          invoiceId: true,
          amount: true,
          advancePaymentId: true,
          paidAt: true,
          invoice: { select: { invoiceNumber: true, status: true } },
        },
        orderBy: [{ paidAt: "desc" }, { id: "desc" }],
      })
    : [];
  const clicked: any = await db.invoicePayment.findFirst({
    where: { id: set.clickedId },
    select: { paymentGroupId: true },
  });
  // scan-ok: draft-payment-not-void — lists the receipt's own legs for the impact text (a display, not a sum or capacity).
  const legRows: any[] = await db.invoicePayment.findMany({
    where: clicked?.paymentGroupId
      ? { paymentGroupId: clicked.paymentGroupId, status: { not: "VOID" } }
      : { id: set.clickedId },
    select: {
      id: true,
      invoiceId: true,
      amount: true,
      invoice: { select: { invoiceNumber: true } },
    },
    orderBy: { id: "asc" },
  });
  let reconciled = true;
  const kept = advances.map((a) => {
    const mine = live.filter((u) => u.advancePaymentId === a.id);
    const reversed = isReversedAdvance(a);
    const paidOut = payoutTotal(refunds.filter((r) => r.advancePaymentId === a.id));
    if (!reversed && !reconcile(a, mine, paidOut).reconciled) reconciled = false;
    return {
      id: a.id as string,
      amount: roundMoney(Number(a.amount)),
      balance: roundMoney(Number(a.balance)),
      reversed,
      uses: mine.length,
      paidOut,
    };
  });
  const keptIds = new Set(kept.filter((a) => !a.reversed).map((a) => a.id));
  return {
    advances: kept,
    uses: live
      .filter((u) => keptIds.has(u.advancePaymentId))
      .map((u) => ({ ...impactLeg(u), writtenOff: u.invoice?.status === "WRITTEN_OFF" })),
    legs: legRows.map(impactLeg),
    reconciled,
    canBill,
  };
}

/** The impact of voiding a row with `status`: what a STAFF_VOID reopens, and whether the void needs a reason. */
export function keptCreditImpact(facts: KeptCreditFacts, status: string): PaymentVoidImpact {
  const kept = facts.advances.filter((a) => !a.reversed);
  const reopening = facts.uses.filter((u) => !u.writtenOff);
  const credit = kept.reduce((s, a) => roundMoney(s + a.amount), 0);
  const unspent = kept.reduce((s, a) => roundMoney(s + a.balance), 0);
  const paidOut = kept.reduce((s, a) => roundMoney(s + a.paidOut), 0);
  return {
    reasonRequired: status === "PAID" && kept.length > 0,
    useCount: facts.uses.length,
    invoiceCount: new Set(reopening.map((u) => u.invoiceId)).size,
    uses: facts.uses,
    credit,
    unspent,
    ...(paidOut > 0 && { paidOut, paidOutBillable: facts.canBill }),
    receiptLegs: facts.legs,
    tooWide: facts.uses.length > KEPT_CREDIT_UNDO_MAX_USES,
    reconciled: facts.reconciled,
    maxUses: KEPT_CREDIT_UNDO_MAX_USES,
  };
}
