import { ConflictException } from "@nestjs/common";
import { roundMoney } from "@routeflow/pricing";
import type { AuditRef, AuditVia } from "@routeflow/types";
import { writeAuditEvent } from "../audit/audit-event";
import { requestAuditActor, type AuditActor } from "../audit/request-actor";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { loadAdvanceSpendability } from "./available-credit";
import { recorderData, type PaymentRecorder } from "../invoices/payment-row-writer";

/**
 * W-1556 (SA-1552): the ONE writer of `AdvancePayment.balance` after the advance is created. Every debit, credit and
 * reversal goes through here, pinned by `advance-balance-writers.pin.spec.ts`; no other file writes the column.
 *
 * Every write is a single conditional statement: Postgres takes the row lock and, at READ COMMITTED, re-checks the
 * WHERE on the row a concurrent writer just committed. So a reversal that commits while a debit waits makes the debit
 * match nothing (W-1556), and a debit that commits while a reversal waits makes the reversal match nothing (W-1554). A
 * write that matches nothing THROWS, so the caller's transaction rolls back with it; never catch and continue. No
 * in-process lock (the customer-level advisory lock in customers.service is unchanged).
 *
 * W-1504 PR-3a (R7): each write also leaves one `customer-credit.*` row on the advance, in the caller's transaction
 * (a failed insert rolls the write back, L-202). Its BEFORE is read under `FOR UPDATE` right before the conditional
 * write: the same row lock that write takes next, so the lock order is unchanged. That read feeds ONLY the audit row,
 * never the WHERE or the DATA: the conditional WHERE is still the guard. AFTER is re-read once the write matched.
 *
 * Every amount is rounded with `roundMoney` before it is written.
 */

/** What the caller adds to the advance's own row: the records the event touched, and `via` when not the request's. */
export type AdvanceAudit = {
  refs: AuditRef[];
  via?: AuditVia;
  /** W-2591: the words the invoice's History shows for this event. */ reason?: string;
  /** A background job names who ran it; a request's own actor is the default. */ actor?: AuditActor;
};
/** A credit names which kind of return it is. */
export type AdvanceCreditAudit = AdvanceAudit & {
  action: "customer-credit.released" | "customer-credit.recredited";
};
/** A reversal names a bounced kept-whole check (W-1649); the default row is "customer-credit.reversed". */
export type AdvanceReverseAudit = AdvanceAudit & { action?: "customer-credit.bounced" };
type CreditAction =
  | AdvanceCreditAudit["action"]
  | "customer-credit.applied"
  | "customer-credit.reversed"
  | "customer-credit.bounced"
  | "customer-credit.refunded";

/** The refs of a driver's at-door over-collection advance (`RUN:<runId>:STOP:<stopId>`). */
export const runStopRefs = (
  runId: string | null | undefined,
  stopId?: string | null,
): AuditRef[] => [
  ...(runId ? [{ type: "RouteRun", id: runId }] : []),
  ...(stopId ? [{ type: "RouteRunStop", id: stopId }] : []),
];

/** A driver's at-door over-collection advance: the invoices it was collected on, the run and stop, via DRIVER. */
export const doorAdvanceAudit = (
  invoiceIds: string[],
  run?: { runId?: string | null; stopId?: string | null },
): AdvanceAudit => ({
  refs: [
    ...invoiceIds.map((id) => ({ type: "Invoice", id })),
    ...runStopRefs(run?.runId, run?.stopId),
  ],
  via: "DRIVER",
});

/** The before figure, under the row lock (scoped by tenant when the caller knows it). Null: no such row. */
async function lockedBalance(
  tx: any,
  id: string,
  tenantId?: string | null,
): Promise<number | null> {
  const rows: Array<{ balance: unknown }> = tenantId
    ? await tx.$queryRaw`SELECT balance FROM "AdvancePayment" WHERE id = ${id} AND "tenantId" = ${tenantId} FOR UPDATE`
    : await tx.$queryRaw`SELECT balance FROM "AdvancePayment" WHERE id = ${id} FOR UPDATE`;
  return rows[0] ? roundMoney(Number(rows[0].balance)) : null;
}

/** One row on the advance, after the write matched: tenant and after figure re-read in this transaction. */
async function auditAdvance(
  tx: any,
  action: CreditAction | "customer-credit.created",
  id: string,
  before: number | null,
  audit: AdvanceAudit,
): Promise<void> {
  const [now]: Array<{ tenantId: string; balance: unknown }> =
    await tx.$queryRaw`SELECT "tenantId", balance FROM "AdvancePayment" WHERE id = ${id}`;
  const actor = audit.actor ?? requestAuditActor();
  await writeAuditEvent(tx, {
    tenantId: now.tenantId,
    action,
    entity: { type: "advance", id },
    actor: audit.via ? { ...actor, via: audit.via } : actor,
    before: before === null ? null : { balance: before },
    after: { balance: roundMoney(Number(now.balance)) },
    refs: audit.refs,
    reason: audit.reason,
  });
}

/** The ONE create door: the advance, then its `customer-credit.created` row. Returns the created advance. */
export async function createAdvanceInTx(
  tx: any,
  data: any,
  by: PaymentRecorder, // W-1503 K2a: who recorded it (required, no default); stamps recordedById / recordedVia
  audit: AdvanceAudit,
): Promise<any> {
  const created = await tx.advancePayment.create({ data: { ...data, ...recorderData(by) } });
  await auditAdvance(tx, "customer-credit.created", created.id, null, audit);
  return created;
}

/** The suffix a run reversal stamps on `reference`; a reversed advance takes no debit and no credit. */
export const REVERSED_SUFFIX = ":REVERSED";

/**
 * The ONE live-use predicate: an InvoicePayment drawn from an advance (`method ADVANCE`) that is not VOID. The check
 * bounce voids exactly these and the frozen figure subtracts exactly these, so both read this constant.
 * scan-ok: draft-payment-not-void (an ADVANCE use is created PAID in the same transaction; it has no DRAFT phase)
 */
export const LIVE_ADVANCE_USE_WHERE = { method: "ADVANCE", status: { not: "VOID" } } as const;

/** Is this advance reversed (its reference carries the `:REVERSED` stamp)? The one in-memory test; a null reference is not. */
export function isReversedAdvance(advance: { reference?: string | null }): boolean {
  return (advance.reference ?? "").endsWith(REVERSED_SUFFIX);
}

/** The columns the kept-whole-check rule reads. */
export type KeptWholeCheckShape = {
  method?: string | null;
  reference?: string | null;
  sourcePaymentId?: string | null;
  legacyDocumentId?: string | null;
  balance?: unknown;
};

/**
 * W-1649: a check kept whole as credit: CHECK, no source payment row (no allocation took part of it), not a driver's
 * door advance (`RUN:`), not an imported opening balance. Staff may mark such an advance bounced; once reversed it
 * IS bounced (the one reader is `isFrozenByBouncedCheck`).
 */
export function isBounceableKeptWholeCheck(advance: KeptWholeCheckShape): boolean {
  return (
    advance.method === "CHECK" &&
    !advance.sourcePaymentId &&
    !advance.legacyDocumentId &&
    !(advance.reference ?? "").startsWith("RUN:")
  );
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
  advance: KeptWholeCheckShape,
): Promise<boolean> {
  if (!isReversedAdvance(advance) || (advance.reference ?? "").startsWith("RUN:")) return false;
  // W-1649: a sourceless CHECK advance has no payment row; the only reverser of one is its own bounce (pinned).
  // The writer's own mark is a reversal: the suffix AND a zero balance (a staff-typed ":REVERSED" reference on a live advance is not one).
  if (!advance.sourcePaymentId)
    return isBounceableKeptWholeCheck(advance) && Number(advance.balance ?? 0) === 0;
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
  return group.some((r) => r.checkStatus === "BOUNCED");
}

/** `reference` is nullable, so "not reversed" must keep a null reference. */
const NOT_REVERSED = {
  OR: [{ reference: null }, { NOT: { reference: { endsWith: REVERSED_SUFFIX } } }],
} as const;
/** W-1899: the same filter for a reader that asks "does this receipt still hold credit" (a read, never a write). */
export const NOT_REVERSED_ADVANCE_WHERE = NOT_REVERSED;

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
 * B1613: and only while its source is spendable (`loadAdvanceSpendability`, the one read), checked under the row lock
 * `lockedBalance` takes: a not-spendable source throws a coded 409 (ADVANCE_NOT_AVAILABLE) and the caller's transaction
 * rolls the draw back. No amount is refused or clamped here (an overpay's excess stays credit).
 * Writes `customer-credit.applied`. Returns the rounded amount drawn.
 */
export async function debitAdvanceBalanceInTx(
  tx: any,
  advanceId: string,
  amount: number,
  /** `action`: a payout to the customer names itself (SA-1552 PR3a); the default is `customer-credit.applied`. */
  audit: AdvanceAudit & { action?: "customer-credit.refunded" },
): Promise<number> {
  const amt = roundMoney(amount);
  const before = await lockedBalance(tx, advanceId);
  const { count } = await tx.advancePayment.updateMany({
    where: { id: advanceId, balance: { gte: amt }, ...NOT_REVERSED },
    data: { balance: { decrement: amt } },
  });
  if (count !== 1) throw changed(advanceId);
  const source = await tx.advancePayment.findUnique({
    where: { id: advanceId },
    select: { sourcePaymentId: true },
  });
  if (source && !(await loadAdvanceSpendability(tx, [source])).spendable(source)) {
    throw new ConflictException({
      code: API_ERROR_CODES.ADVANCE_NOT_AVAILABLE,
      message: `Advance ${advanceId} comes from a payment that is not confirmed, so it cannot be spent. Nothing was applied.`,
    });
  }
  await auditAdvance(tx, audit.action ?? "customer-credit.applied", advanceId, before, audit);
  return amt;
}

/**
 * Return `amount` to an advance (an application voided, deleted or released): only while it is not reversed. With
 * `capAtAmount` the balance never rises above the advance's own amount (`LEAST(amount, balance + x)`, one statement).
 * `tenantId`, when known, scopes the capped write as defense in depth (credit-notes B406). Throws a coded 409
 * (ADVANCE_REVERSED) when nothing matched. Writes the audit's action (released or recredited). Returns the rounded amount.
 */
export async function creditAdvanceBalanceInTx(
  tx: any,
  advanceId: string,
  amount: number,
  opts: { capAtAmount?: boolean; tenantId?: string | null },
  audit: AdvanceCreditAudit,
): Promise<number> {
  const amt = roundMoney(amount);
  const before = await lockedBalance(tx, advanceId, opts.tenantId);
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
  await auditAdvance(tx, audit.action, advanceId, before, audit);
  return amt;
}

/**
 * Reverse an untouched advance: zero its balance and stamp `:REVERSED`, only while balance and reference are still
 * what the caller read (W-1554). Returns the matched row count (0 or 1); the caller decides what a 0 means. Writes
 * `customer-credit.reversed` only when it matched.
 */
export async function reverseAdvanceBalanceInTx(
  tx: any,
  read: { id: string; balance: unknown; reference: string | null },
  audit: AdvanceReverseAudit,
): Promise<number> {
  const before = await lockedBalance(tx, read.id);
  const { count } = await tx.advancePayment.updateMany({
    where: { id: read.id, balance: read.balance, reference: read.reference },
    data: { balance: 0, reference: `${read.reference ?? ""}${REVERSED_SUFFIX}` }, // C3: a null reference stamps ":REVERSED"
  });
  if (count === 1)
    await auditAdvance(tx, audit.action ?? "customer-credit.reversed", read.id, before, audit);
  return count;
}
