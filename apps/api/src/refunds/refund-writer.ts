import { randomUUID, createHash } from "crypto";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
} from "@nestjs/common";
import type { AuditRef, CustomerRefundStatus } from "@routeflow/types";
import { COUNTER_DEFAULT_REGISTER, isWholeCents, roundMoney } from "@routeflow/pricing";
import { requestAuditActor } from "../audit/request-actor";
import { writeAuditEvent } from "../audit/audit-event";
import { API_ERROR_CODES, IDEMPOTENCY_KEY_CONFLICT } from "../common/api-error-codes";
import { withKeptCreditLock } from "../invoices/kept-credit-undo";
import { lockCreditNotes } from "../credit-notes/credit-note-locks";
import { debitAdvanceBalanceInTx } from "../customers/advance-balance-write";
import type { PrismaService } from "../prisma/prisma.service";
import { dbClockNow, lockCounterClose } from "../returns/counter-close-lock";
import { assertCounterWindowOpen } from "../returns/counter-close-window";
import {
  REFUND_CREDIT_TENDERS,
  refundCreditChanged,
  assertRefundEligible,
  type RefundSource,
} from "./refund-eligibility";
import { readRefundById, readRefundByKey } from "./refund-reader";

/**
 * SA-1552 PR1: the ONE writer of `CustomerRefund` for a customer's credit (an advance or a credit note); nothing calls it
 * yet (the route is PR3a). `recordRefundInTx` and `decideRefundInTx` run inside the caller's transaction, after the
 * caller took the order-merge advisory lock on the customer (`recordRefund` and `decideRefund` are the outer entries
 * that do). The order of every path, which is the record's section 3:
 *
 *   1. order-merge advisory lock on the customer (outer)
 *   2. counter-close SHARED, the transaction's first statement, only when the row names a register
 *   3. the key claim (the insert; a same-key retry replays the stored row), or the REQUESTED row's own lock (decide)
 *   4. the source row lock: the one AdvancePayment FOR UPDATE, or the credit note FOR NO KEY UPDATE
 *   5. eligibility again, under that lock (`assertRefundEligible`)
 *   6. the conditional balance write, which must change exactly one row (an advance through `debitAdvanceBalanceInTx`)
 *   7. PAID with the database clock, then the awaited audit row
 * A refusal anywhere throws, so the claim and everything after it roll back: a refused request leaves no row.
 *
 * REQUESTED moves no money and reserves nothing. Every amount is a whole-cent figure (`isWholeCents`) and every write
 * is rounded with `roundMoney`; no balance formula lives here.
 */

export interface RecordRefundInput {
  tenantId: string;
  customerId: string;
  sourceKind: "ADVANCE" | "CREDIT_NOTE";
  sourceId: string;
  /** W-3198: the sale whose cash this is; it then counts against that sale's cash. */
  orderId?: string;
  amount: number;
  tender: (typeof REFUND_CREDIT_TENDERS)[number];
  /** A non-cash tender needs one (a check number, a transfer id). */
  reference?: string | null;
  reason: string;
  reasonCode?: string | null;
  /** The drawer the cash leaves (null: an office payout, no till event). */
  registerKey: string | null;
  /** The `Idempotency-Key`: required, a retry replays by it. */
  idempotencyKey: string;
  requestedById: string;
  /** The approval threshold in force (PR3a reads the setting). At or under it, a payout is one step. */
  threshold: number;
  /** The requester may approve their own request (an admin): pay in this one step. */
  selfApprove: boolean;
}

export interface DecideRefundInput {
  tenantId: string;
  refundId: string;
  decision: "APPROVE" | "REJECT";
  decidedById: string;
  /** Required for both outcomes. */
  reason: string;
}

export interface RefundResult {
  id: string;
  status: CustomerRefundStatus;
  amount: number;
  /** True when a same-key retry returned the stored row. */
  replayed: boolean;
}

const invalid = (reason: string, message: string) =>
  new BadRequestException({ code: API_ERROR_CODES.REFUND_REQUEST_INVALID, reason, message });
const notAvailable = (message: string) =>
  new ConflictException({ code: API_ERROR_CODES.REFUND_NOT_AVAILABLE, message });

/** The request's own shape, checked before any statement. */
function validate(input: RecordRefundInput): void {
  if (!isWholeCents(input.amount) || input.amount < 0.01)
    throw invalid("AMOUNT", "Enter an amount in dollars and cents, at least $0.01.");
  if (!(REFUND_CREDIT_TENDERS as readonly string[]).includes(input.tender))
    throw invalid("TENDER", "Pick how the money goes back.");
  if (!input.reason?.trim()) throw invalid("REASON", "Say why this credit is being paid out.");
  if (input.tender !== "CASH" && !input.reference?.trim())
    throw invalid("REFERENCE", "Add the check number or transfer reference.");
  if (!input.idempotencyKey?.trim()) throw invalid("KEY", "A payout needs an Idempotency-Key.");
  if (!input.requestedById || !input.tenantId || !input.customerId || !input.sourceId)
    throw invalid("REQUEST", "The request is missing who, where or which credit.");
}

/** What the retry must repeat to replay: the figures and the source, never who the server resolved. */
const hashOf = (i: RecordRefundInput): string =>
  createHash("sha256")
    .update(
      JSON.stringify([
        i.sourceKind,
        i.customerId,
        i.sourceId,
        roundMoney(i.amount),
        i.tender,
        i.reference?.trim() ?? null,
        i.reason.trim(),
        i.reasonCode ?? null,
        i.registerKey ?? null,
      ]),
    )
    .digest("hex");

/** The source row of THIS business and THIS customer, or a 404 that reads like a missing credit. */
async function loadSource(tx: any, i: RecordRefundInput): Promise<RefundSource> {
  const where = { id: i.sourceId, tenantId: i.tenantId };
  const row =
    i.sourceKind === "ADVANCE"
      ? await tx.advancePayment.findFirst({ where })
      : await tx.creditNote.findFirst({ where });
  if (!row || row.customerId !== i.customerId) throw new NotFoundException("Credit not found");
  return { kind: i.sourceKind, row } as RefundSource;
}

/** The source row lock of step 4, then its fresh read (the unlocked one only proved ownership). */
async function lockSource(tx: any, i: RecordRefundInput): Promise<RefundSource> {
  if (i.sourceKind === "ADVANCE")
    await tx.$queryRaw`SELECT id FROM "AdvancePayment" WHERE id = ${i.sourceId} AND "tenantId" = ${i.tenantId} FOR UPDATE`;
  else await lockCreditNotes(tx, i.tenantId, [i.sourceId]);
  const source = await loadSource(tx, i).catch((e) => {
    if (e instanceof NotFoundException) throw refundCreditChanged(); // moved to another customer meanwhile
    throw e;
  });
  return source;
}

/** A register has no table: it is known to a business when its till has a close or a counter sale (or is the default one). */
async function assertRegisterOfTenant(tx: any, tenantId: string, key: string): Promise<void> {
  if (key === COUNTER_DEFAULT_REGISTER) return;
  const where = { tenantId, registerKey: key };
  const select = { id: true };
  // Cheapest first: the drawer events (an opening float counts), then past closes, then sales.
  const known =
    (await tx.counterDrawerEvent.findFirst({ where, select })) ||
    (await tx.counterDayClose.findFirst({ where, select })) ||
    (await tx.order.findFirst({ where, select }));
  if (!known)
    throw new BadRequestException({
      code: API_ERROR_CODES.REFUND_REGISTER_UNKNOWN,
      message: "That register is not one of this business's.",
    });
}

const sourceRef = (kind: string, id: string): AuditRef => ({
  type: kind === "ADVANCE" ? "AdvancePayment" : "CreditNote",
  id,
});

/** Step 6 for a note: one conditional statement, in the one place that raises a note's use for a payout. */
async function raiseNoteUsed(tx: any, tenantId: string, id: string, amount: number): Promise<void> {
  const n = await tx.$executeRaw`UPDATE "CreditNote"
    SET "amountUsed" = "amountUsed" + ${amount}::numeric,
        status = CASE WHEN "amountUsed" + ${amount}::numeric >= amount - 0.001 THEN 'APPLIED'::"CreditNoteStatus" ELSE status END
    WHERE id = ${id} AND "tenantId" = ${tenantId} AND status <> 'VOID' AND "amountUsed" + ${amount}::numeric <= amount`;
  if (n !== 1) throw refundCreditChanged();
}

/** Steps 6 and 7: the balance write (count 1), PAID with the database clock, the audit row. */
async function payOutInTx(
  tx: any,
  row: {
    id: string;
    tenantId: string;
    customerId: string;
    advancePaymentId: string | null;
    creditNoteId: string | null;
    amount: unknown;
    tender: string | null;
    status: string;
  },
  by: {
    paidById: string;
    decidedById: string | null;
    decisionReason: string | null;
    reason: string;
  },
): Promise<RefundResult> {
  const amount = roundMoney(Number(row.amount));
  const actor = requestAuditActor();
  const refundedAt = await dbClockNow(tx);
  if (row.advancePaymentId)
    await debitAdvanceBalanceInTx(tx, row.advancePaymentId, amount, {
      refs: [{ type: "CustomerRefund", id: row.id }],
      actor,
      action: "customer-credit.refunded",
    });
  else await raiseNoteUsed(tx, row.tenantId, row.creditNoteId as string, amount);
  const done = await tx.customerRefund.updateMany({
    where: { id: row.id, tenantId: row.tenantId, status: "REQUESTED" },
    data: {
      status: "PAID",
      paidById: by.paidById,
      refundedAt,
      ...(by.decidedById
        ? { decidedById: by.decidedById, decidedAt: refundedAt, decisionReason: by.decisionReason }
        : {}),
    },
  });
  if (done.count !== 1) throw notAvailable("This refund was already decided. Nothing was changed.");
  const kind = row.advancePaymentId ? "ADVANCE" : "CREDIT_NOTE";
  await writeAuditEvent(tx, {
    tenantId: row.tenantId,
    action: "refund.paid",
    entity: { type: "CustomerRefund", id: row.id },
    actor,
    before: { status: row.status, amount },
    after: { status: "PAID", amount, tender: row.tender, sourceKind: kind },
    reason: by.reason,
    refs: [
      sourceRef(kind, (row.advancePaymentId ?? row.creditNoteId) as string),
      { type: "Customer", id: row.customerId },
    ],
  });
  return { id: row.id, status: "PAID", amount, replayed: false };
}

/** The stored row of a same-key retry, or the 409 when the body differs. */
function replayOf(prior: any, requestHash: string): RefundResult {
  if (!prior || prior.requestHash !== requestHash)
    throw new ConflictException({
      code: IDEMPOTENCY_KEY_CONFLICT,
      message: "This Idempotency-Key was used for a different payout. Nothing was changed.",
    });
  return {
    id: prior.id,
    status: prior.status,
    amount: roundMoney(Number(prior.amount)),
    replayed: true,
  };
}

/**
 * Pay out or request a refund of one credit, inside the caller's transaction (see the order above). Returns the stored
 * row's id and state; a same-key retry with the same body returns it again with `replayed`, a different body is a 409
 * IDEMPOTENCY_KEY_CONFLICT.
 */
export async function recordRefundInTx(tx: any, input: RecordRefundInput): Promise<RefundResult> {
  validate(input);
  if (input.registerKey) await lockCounterClose(tx, input.tenantId, input.registerKey);
  const requestHash = hashOf(input);
  // A retry replays the stored row BEFORE any check that today's state could fail (a day closed, a credit moved since).
  const stored = await readRefundByKey(tx, input.tenantId, input.idempotencyKey);
  if (stored) return replayOf(stored, requestHash);
  if (input.registerKey) {
    await assertRegisterOfTenant(tx, input.tenantId, input.registerKey);
    await assertCounterWindowOpen(tx, input.tenantId, input.registerKey, await dbClockNow(tx));
  }
  const first = await loadSource(tx, input);
  const now = await dbClockNow(tx);
  const amount = roundMoney(input.amount);
  const id = randomUUID();
  const claimed = await tx.customerRefund.createMany({
    skipDuplicates: true,
    data: [
      {
        id,
        tenantId: input.tenantId,
        customerId: input.customerId,
        sourceKind: input.sourceKind,
        advancePaymentId: input.sourceKind === "ADVANCE" ? input.sourceId : null,
        creditNoteId: input.sourceKind === "CREDIT_NOTE" ? input.sourceId : null,
        invoiceId: first.kind === "CREDIT_NOTE" ? first.row.invoiceId : null,
        orderId: input.orderId ?? null,
        amount,
        tender: input.tender,
        reference: input.reference?.trim() || null,
        status: "REQUESTED",
        reason: input.reason.trim(),
        reasonCode: input.reasonCode ?? null,
        requestedById: input.requestedById,
        requestedAt: now,
        thresholdAtRequest: roundMoney(input.threshold),
        registerKey: input.registerKey,
        idempotencyKey: input.idempotencyKey,
        requestHash,
      },
    ],
  });
  if (claimed.count !== 1) {
    return replayOf(await readRefundByKey(tx, input.tenantId, input.idempotencyKey), requestHash);
  }
  const source = await lockSource(tx, input);
  const { needsApproval } = await assertRefundEligible(tx, { source, amount, now });
  const row = {
    id,
    tenantId: input.tenantId,
    customerId: input.customerId,
    advancePaymentId: input.sourceKind === "ADVANCE" ? input.sourceId : null,
    creditNoteId: input.sourceKind === "CREDIT_NOTE" ? input.sourceId : null,
    amount,
    tender: input.tender,
    status: "REQUESTED",
  };
  if (input.selfApprove || (!needsApproval && amount <= roundMoney(input.threshold)))
    return payOutInTx(tx, row, {
      paidById: input.requestedById,
      decidedById: input.selfApprove ? input.requestedById : null,
      decisionReason: null,
      reason: input.reason.trim(),
    });
  await writeAuditEvent(tx, {
    tenantId: input.tenantId,
    action: "refund.requested",
    entity: { type: "CustomerRefund", id },
    actor: requestAuditActor(),
    before: null,
    after: { status: "REQUESTED", amount, tender: input.tender, sourceKind: input.sourceKind },
    reason: input.reason.trim(),
    refs: [sourceRef(input.sourceKind, input.sourceId), { type: "Customer", id: input.customerId }],
  });
  return { id, status: "REQUESTED", amount, replayed: false };
}

/**
 * Decide a REQUESTED refund inside the caller's transaction. `registerKey` is the one the caller read from the row before
 * taking the customer lock; it is checked against the locked row. APPROVE re-runs eligibility under the source lock and
 * pays (a credit spent, frozen or voided since is a 409 and the row stays REQUESTED); REJECT moves nothing.
 */
export async function decideRefundInTx(
  tx: any,
  input: DecideRefundInput & { registerKey: string | null; customerId: string },
): Promise<RefundResult> {
  if (!input.reason?.trim())
    throw invalid("REASON", "Say why you are approving or declining this payout.");
  if (input.registerKey) {
    await lockCounterClose(tx, input.tenantId, input.registerKey);
    if (input.decision === "APPROVE")
      await assertCounterWindowOpen(tx, input.tenantId, input.registerKey, await dbClockNow(tx));
  }
  await tx.$queryRaw`SELECT id FROM "CustomerRefund" WHERE id = ${input.refundId} AND "tenantId" = ${input.tenantId} FOR UPDATE`;
  const row = await readRefundById(tx, input.tenantId, input.refundId);
  if (!row) throw new NotFoundException("Refund not found");
  if (row.customerId !== input.customerId)
    throw notAvailable(
      "This refund moved to another customer while it was being decided. Try again. Nothing was changed.",
    );
  if (row.status !== "REQUESTED")
    throw notAvailable("This refund was already decided. Nothing was changed.");
  if ((row.registerKey ?? null) !== input.registerKey)
    throw notAvailable("This refund's drawer changed while it was being decided. Try again.");
  const amount = roundMoney(Number(row.amount));
  const reason = input.reason.trim();
  if (input.decision === "REJECT") {
    await tx.customerRefund.updateMany({
      where: { id: row.id, tenantId: row.tenantId, status: "REQUESTED" },
      data: {
        status: "REJECTED",
        decidedById: input.decidedById,
        decidedAt: await dbClockNow(tx),
        decisionReason: reason,
      },
    });
    await writeAuditEvent(tx, {
      tenantId: row.tenantId,
      action: "refund.decided",
      entity: { type: "CustomerRefund", id: row.id },
      actor: requestAuditActor(),
      before: { status: "REQUESTED", amount },
      after: { status: "REJECTED", amount },
      reason,
      refs: [
        sourceRef(row.sourceKind, row.advancePaymentId ?? row.creditNoteId),
        { type: "Customer", id: row.customerId },
      ],
    });
    return { id: row.id, status: "REJECTED", amount, replayed: false };
  }
  const i = {
    tenantId: row.tenantId,
    customerId: row.customerId,
    sourceKind: row.sourceKind,
    sourceId: row.advancePaymentId ?? row.creditNoteId,
  } as RecordRefundInput;
  const source = await lockSource(tx, i);
  await assertRefundEligible(tx, { source, amount, now: await dbClockNow(tx) }).catch((e) => {
    // Section 1: at approval, a credit that was spent, frozen, voided, expired or capped is one answer.
    const code = e instanceof HttpException ? (e.getResponse() as { code?: string }).code : null;
    const changed: unknown[] = [
      API_ERROR_CODES.REFUND_NOT_AVAILABLE,
      API_ERROR_CODES.REFUND_REQUEST_INVALID, // its amount was valid when asked for
    ];
    throw changed.includes(code) ? refundCreditChanged() : e;
  });
  return payOutInTx(tx, row, {
    paidById: input.decidedById,
    decidedById: input.decidedById,
    decisionReason: reason,
    reason,
  });
}

/**
 * Cancel a REQUESTED refund (the requester, or an admin). Moves no money. Counter-close is not taken: a cancel never dates
 * a till event. A refund that is not REQUESTED (paid, rejected, already cancelled) is a 409 and nothing changes.
 */
export async function cancelRefundInTx(
  tx: any,
  input: { tenantId: string; refundId: string; cancelledById: string; isAdmin: boolean },
): Promise<RefundResult> {
  await tx.$queryRaw`SELECT id FROM "CustomerRefund" WHERE id = ${input.refundId} AND "tenantId" = ${input.tenantId} FOR UPDATE`;
  const row = await readRefundById(tx, input.tenantId, input.refundId);
  if (!row) throw new NotFoundException("Refund not found");
  if (row.status !== "REQUESTED")
    throw notAvailable("This refund was already decided. Nothing was changed.");
  if (!input.isAdmin && row.requestedById !== input.cancelledById)
    throw new ForbiddenException({
      code: API_ERROR_CODES.REFUND_NOT_PERMITTED,
      message: "Only the person who asked, or an admin, can cancel this.",
    });
  const amount = roundMoney(Number(row.amount));
  await tx.customerRefund.updateMany({
    where: { id: row.id, tenantId: row.tenantId, status: "REQUESTED" },
    data: {
      status: "CANCELLED",
      decidedById: input.cancelledById,
      decidedAt: await dbClockNow(tx),
    },
  });
  await writeAuditEvent(tx, {
    tenantId: row.tenantId,
    action: "refund.cancelled",
    entity: { type: "CustomerRefund", id: row.id },
    actor: requestAuditActor(),
    before: { status: "REQUESTED", amount },
    after: { status: "CANCELLED", amount },
    refs: [
      sourceRef(row.sourceKind, row.advancePaymentId ?? row.creditNoteId),
      { type: "Customer", id: row.customerId },
    ],
  });
  return { id: row.id, status: "CANCELLED", amount, replayed: false };
}

export async function recordRefund(
  prisma: PrismaService,
  input: RecordRefundInput,
): Promise<RefundResult> {
  validate(input);
  return withKeptCreditLock(input.customerId, () =>
    prisma.tenantTransaction((tx) => recordRefundInTx(tx, input)),
  );
}

export async function decideRefund(
  prisma: PrismaService,
  input: DecideRefundInput,
): Promise<RefundResult> {
  const row = await readRefundById(prisma.forTenant(), input.tenantId, input.refundId);
  if (!row) throw new NotFoundException("Refund not found");
  return withKeptCreditLock(row.customerId, () =>
    prisma.tenantTransaction((tx) =>
      decideRefundInTx(tx, {
        ...input,
        registerKey: row.registerKey ?? null,
        customerId: row.customerId,
      }),
    ),
  );
}

/**
 * The customer merge's step: every refund of the secondary moves to the primary (the secondary is then deleted). A
 * SUPER_ADMIN merge runs with no tenant (`null`), as the merge's other moves do; the customer id is still required.
 */
export async function repointCustomerRefundsInTx(
  tx: any,
  tenantId: string | null,
  fromCustomerId: string,
  toCustomerId: string,
): Promise<number> {
  if (!fromCustomerId || !toCustomerId)
    throw new TypeError("repointCustomerRefundsInTx: both customers are required");
  const moved = await tx.customerRefund.updateMany({
    where: { customerId: fromCustomerId, ...(tenantId ? { tenantId } : {}) },
    data: { customerId: toCustomerId },
  });
  return moved.count;
}

/**
 * W-3361: the PAID payouts of one credit memo move to another, and the use they stand for with them. When the money is `billed`
 * on its own invoice, the row names no sale any more and no longer uses up a sale's cash (W-3198); otherwise it stays given. The
 * amount, day, tender and till stay, so a closed day does too. The caller holds the first memo's lock.
 */
export async function movePaidPayoutsInTx(
  tx: any,
  i: {
    tenantId: string;
    ids: string[];
    amount: number;
    from: string;
    to: string;
    billed: boolean;
    refs: AuditRef[];
    reason: string;
  },
): Promise<void> {
  await tx.customerRefund.updateMany({
    where: { tenantId: i.tenantId, creditNoteId: i.from, id: { in: i.ids } },
    data: { creditNoteId: i.to, ...(i.billed && { orderId: null }) },
  });
  await raiseNoteUsed(tx, i.tenantId, i.from, -i.amount);
  await raiseNoteUsed(tx, i.tenantId, i.to, i.amount);
  const [before, after] = [i.from, i.to].map((id) => sourceRef("CREDIT_NOTE", id));
  for (const id of i.ids)
    await writeAuditEvent(tx, {
      tenantId: i.tenantId,
      action: "refund.moved",
      entity: { type: "CustomerRefund", id },
      actor: requestAuditActor(),
      before: { creditNoteId: i.from },
      after: { creditNoteId: i.to },
      reason: i.reason,
      refs: [before, after, ...i.refs],
    });
}

/** The financial-data wipe's step: the tenant's refund rows go before the invoices, notes and advances they point at. */
export async function deleteTenantRefundsInTx(tx: any, tenantId: string): Promise<number> {
  return (await tx.customerRefund.deleteMany({ where: { tenantId } })).count;
}
