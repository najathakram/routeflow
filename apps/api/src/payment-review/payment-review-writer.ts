import { randomUUID } from "crypto";
import { BadRequestException, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { DEDUPE_STATUSES, toCents } from "@routeflow/pricing";
import type {
  PaymentReviewFlagResult,
  PaymentReviewKeepResult,
  PaymentReviewMarkRequest,
  PaymentReviewRestoreResult,
} from "@routeflow/types/api/payment-review";
import { assertReasonGiven, writeAuditEvent } from "../audit/audit-event";
import { AUDIT_REASON_MAX } from "../audit/audit-event-registry";
import type { AuditActor } from "../audit/request-actor";
import { MAX_FOLLOW_UP_PAGE } from "../collections/follow-up-worklist";
import { API_ERROR_CODES } from "../common/api-error-codes";
import {
  duplicateGroupKey,
  duplicateShortlistKey,
  groupExcessAdvances,
  normalizePaymentRef,
} from "../invoices/payment-ref-dedupe";
import { isPaymentReviewCategory } from "../invoices/payment-review-categories";
import type { PrismaService } from "../prisma/prisma.service";

/**
 * W-1491 P2 (D5-D8): the ONE writer of `PaymentReviewDismissal` and of `InvoicePayment.disputedAt/ById/Reason`. It moves
 * no money: a mark hides a row from the review lists, a flag labels a payment, and both leave every balance, aging
 * figure and statement as it was. Every target is resolved through `invoice.tenantId` (a payment; legacy rows can carry a
 * null `tenantId`) or `tenantId` (an advance), so another tenant's id is a 404 that stores nothing. A mark covers every
 * leg of its payment event (`paymentGroupId`, VOID legs included, L-439). Inserts are `ON CONFLICT DO NOTHING RETURNING`,
 * never a create that catches P2002 (a failed statement poisons the transaction, 25P02), so a second Keep is `already`.
 * It runs on the base client with explicit tenant predicates, as the reader does (a `tenantTransaction` would stamp the
 * tenant onto the legacy rows' queries and hide them).
 */
export interface ReviewWriteCtx {
  tenantId: string;
  /** The signed-in staff user (the mark's `userId`, the flag's `disputedById`). */
  userId: string;
  actor: AuditActor;
  /** The tenant's time zone: the paid day of a duplicate group (the reader's rule). Null = UTC day. */
  timeZone?: string | null;
}
export interface ReviewWriterDeps {
  db: Pick<PrismaService, "$transaction">;
}

/** The categories a mark may name: DISPUTED (a payment flag, cleared with Clear flag) and OVERPAID (deferred) may not. */
const MARKABLE = new Set(["UNAPPLIED", "POSSIBLE_DUPLICATE", "STALE_DRAFT", "UNCLEARED_CHEQUE"]);

function refuse(message: string, code?: string): never {
  throw new BadRequestException(code ? { code, message } : message);
}

/** The refusals that need no read: category, target kind and count. */
function checkMarkRequest({ category, targets }: PaymentReviewMarkRequest): void {
  if (!isPaymentReviewCategory(category) || !MARKABLE.has(category))
    refuse("This kind of review row cannot be checked off.");
  if (!Array.isArray(targets) || targets.length === 0 || targets.length > MAX_FOLLOW_UP_PAGE)
    refuse(`Choose between 1 and ${MAX_FOLLOW_UP_PAGE} rows.`);
  const want = category === "UNAPPLIED" ? "ADVANCE" : "PAYMENT";
  if (targets.some((t) => t.kind !== want || !t.id)) refuse(`${category} rows are ${want} rows.`);
}

interface Covered {
  id: string;
  invoiceId: string | null;
  /** True for a row the caller named; false for another leg of its payment event. */
  named: boolean;
}

interface NamedPayment {
  id: string;
  paymentGroupId: string | null;
  method: string;
  reference: string | null;
  paidAt: Date;
  amount: unknown;
  invoice: { customerId: string };
}
interface Leg {
  paymentGroupId: string | null;
  amount: unknown;
  status: string;
}

/**
 * D6 + N7: the named payments must be ONE real duplicate group, with the reader's exact key (shortlist key, the
 * event's judged cents, paid day; one shared helper). Derived here, never read from the client's `groupKey`, so a
 * made-up shared key cannot hide unrelated payments, and two groups that differ only in amount are two groups.
 */
async function requireOneDuplicateGroup(
  tx: Prisma.TransactionClient,
  found: NamedPayment[],
  legs: Leg[],
  timeZone: string | null,
): Promise<void> {
  const keys = new Set<string | null>();
  const events = new Map<string, string | null>();
  for (const p of found) {
    const eventId = p.paymentGroupId ?? p.id;
    if (events.has(eventId)) continue;
    const short = duplicateShortlistKey(
      p.invoice.customerId,
      p.method,
      normalizePaymentRef(p.reference),
    );
    let key: string | null = null;
    if (short) {
      const rows = p.paymentGroupId
        ? legs.filter((l) => l.paymentGroupId === p.paymentGroupId && isDedupeStatus(l.status))
        : [p];
      const own = p.paymentGroupId
        ? await groupExcessAdvances(tx, {
            customerId: p.invoice.customerId,
            method: p.method,
            normRef: normalizePaymentRef(p.reference),
            groupId: p.paymentGroupId,
          })
        : [];
      const cents =
        rows.reduce((sum, r) => sum + toCents(Number(r.amount)), 0) +
        own.reduce((sum, a) => sum + a.cents, 0);
      key = duplicateGroupKey(short, cents, p.paidAt, timeZone);
    }
    events.set(eventId, key);
    keys.add(key);
  }
  if (keys.size !== 1 || keys.has(null))
    refuse("Mark one repeated payment at a time.", API_ERROR_CODES.REVIEW_GROUP_TOO_WIDE);
}
const isDedupeStatus = (status: string) => (DEDUPE_STATUSES as readonly string[]).includes(status);

/** Resolves the named rows inside this tenant (404 for any other), then adds every leg of a split payment's event. */
async function resolveCovered(
  tx: Prisma.TransactionClient,
  tenantId: string,
  req: PaymentReviewMarkRequest,
  timeZone: string | null,
): Promise<Covered[]> {
  const ids = [...new Set(req.targets.map((t) => t.id))];
  const notFound = () => new NotFoundException("A selected row was not found.");
  if (req.category === "UNAPPLIED") {
    const found = await tx.advancePayment.findMany({
      where: { id: { in: ids }, tenantId },
      select: { id: true },
    });
    if (found.length !== ids.length) throw notFound();
    return ids.sort().map((id) => ({ id, invoiceId: null, named: true }));
  }
  const found = await tx.invoicePayment.findMany({
    where: { id: { in: ids }, invoice: { tenantId } },
    select: {
      id: true,
      paymentGroupId: true,
      invoiceId: true,
      method: true,
      reference: true,
      paidAt: true,
      amount: true,
      invoice: { select: { customerId: true } },
    },
  });
  if (found.length !== ids.length) throw notFound();
  const covered = new Map<string, Covered>(
    found.map((p) => [p.id, { id: p.id, invoiceId: p.invoiceId, named: true }]),
  );
  const groups = [...new Set(found.flatMap((p) => (p.paymentGroupId ? [p.paymentGroupId] : [])))];
  const legs = groups.length
    ? await tx.invoicePayment.findMany({
        where: { paymentGroupId: { in: groups }, invoice: { tenantId } },
        select: { id: true, invoiceId: true, paymentGroupId: true, amount: true, status: true },
      })
    : [];
  if (req.category === "POSSIBLE_DUPLICATE" && found.length > 1)
    await requireOneDuplicateGroup(tx, found, legs, timeZone);
  for (const l of legs)
    if (!covered.has(l.id)) covered.set(l.id, { id: l.id, invoiceId: l.invoiceId, named: false });
  // sorted by id before any INSERT or DELETE: two staff marking legs of one split payment lock in the same order
  return [...covered.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
}

const targetColumn = (advance: boolean) =>
  Prisma.raw(advance ? '"advancePaymentId"' : '"paymentId"');

async function audit(
  tx: Prisma.TransactionClient,
  ctx: ReviewWriteCtx,
  advance: boolean,
  row: Covered,
  kind: "kept" | "restored",
  category: string,
): Promise<void> {
  await writeAuditEvent(tx, {
    tenantId: ctx.tenantId,
    action: advance ? `advance.review-${kind}` : `payment.review-${kind}`,
    entity: { type: advance ? "advance" : "payment", id: row.id },
    actor: ctx.actor,
    // a mark appears (before nothing, after the category); a restore removes it (before the category, after nothing)
    before: kind === "restored" ? { category } : null,
    after: kind === "restored" ? null : { category },
    refs: row.invoiceId ? [{ type: "Invoice", id: row.invoiceId }] : [],
  });
}

/** The shared opening of keep and restore: check the request, resolve and group-check the targets, id order. */
async function withCovered<T>(
  { db }: ReviewWriterDeps,
  ctx: ReviewWriteCtx,
  req: PaymentReviewMarkRequest,
  work: (
    tx: Prisma.TransactionClient,
    covered: Covered[],
    advance: boolean,
    col: Prisma.Sql,
  ) => Promise<T>,
): Promise<T> {
  checkMarkRequest(req);
  const advance = req.category === "UNAPPLIED";
  return db.$transaction(async (tx) =>
    work(
      tx,
      await resolveCovered(tx, ctx.tenantId, req, ctx.timeZone ?? null),
      advance,
      targetColumn(advance),
    ),
  );
}

/** "Checked, keep it" / "Keep as credit" / "Not a duplicate": hides the rows from their review list; money unchanged. */
export async function keepReviewTargets(
  deps: ReviewWriterDeps,
  ctx: ReviewWriteCtx,
  req: PaymentReviewMarkRequest,
): Promise<PaymentReviewKeepResult> {
  return withCovered(deps, ctx, req, async (tx, covered, advance, col) => {
    const out = { kept: 0, already: 0 };
    for (const row of covered) {
      const made = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        INSERT INTO "PaymentReviewDismissal" ("id", "tenantId", ${col}, "category", "userId")
        VALUES (${randomUUID()}, ${ctx.tenantId}, ${row.id}, ${req.category}, ${ctx.userId})
        ON CONFLICT ("tenantId", ${col}, "category") WHERE ${col} IS NOT NULL DO NOTHING
        RETURNING "id"`);
      if (made.length) await audit(tx, ctx, advance, row, "kept", req.category);
      if (row.named) out[made.length ? "kept" : "already"] += 1;
    }
    return out;
  });
}

/** "Bring back": deletes the marks of the covered rows (a row with no mark is skipped, never an error). */
export async function restoreReviewTargets(
  deps: ReviewWriterDeps,
  ctx: ReviewWriteCtx,
  req: PaymentReviewMarkRequest,
): Promise<PaymentReviewRestoreResult> {
  return withCovered(deps, ctx, req, async (tx, covered, advance, col) => {
    let restored = 0;
    for (const row of covered) {
      const gone = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        DELETE FROM "PaymentReviewDismissal"
        WHERE "tenantId" = ${ctx.tenantId} AND "category" = ${req.category} AND ${col} = ${row.id}
        RETURNING "id"`);
      if (!gone.length) continue;
      restored += 1;
      await audit(tx, ctx, advance, row, "restored", req.category);
    }
    return { restored };
  });
}

/** Sets (reason given) or clears (reason null) the payment's flag. A flag only: the payment still counts everywhere. */
async function setFlag(
  { db }: ReviewWriterDeps,
  ctx: ReviewWriteCtx,
  paymentId: string,
  reason: string | null,
): Promise<PaymentReviewFlagResult> {
  return db.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT p."id" FROM "InvoicePayment" p JOIN "Invoice" i ON i."id" = p."invoiceId"
      WHERE p."id" = ${paymentId} AND i."tenantId" = ${ctx.tenantId} FOR UPDATE OF p`);
    const p = locked.length
      ? await tx.invoicePayment.findFirst({
          where: { id: paymentId, invoice: { tenantId: ctx.tenantId } },
          select: { invoiceId: true, disputedAt: true, disputeReason: true },
        })
      : null;
    if (!p) throw new NotFoundException("Payment not found.");
    const flagged = Boolean(p.disputedAt);
    if (reason === null ? !flagged : flagged && p.disputeReason === reason)
      return { changed: false };
    await tx.invoicePayment.update({
      where: { id: paymentId },
      data: {
        disputedAt: reason === null ? null : new Date(),
        disputedById: reason === null ? null : ctx.userId,
        disputeReason: reason,
      },
    });
    await writeAuditEvent(tx, {
      tenantId: ctx.tenantId,
      action: reason === null ? "payment.flag-cleared" : "payment.flagged",
      entity: { type: "payment", id: paymentId },
      actor: ctx.actor,
      before: { flagged, note: p.disputeReason ?? null },
      after: { flagged: reason !== null, note: reason },
      reason,
      refs: [{ type: "Invoice", id: p.invoiceId }],
    });
    return { changed: true };
  });
}

/** "Flag payment": a note is required (`assertReasonGiven`). */
export async function flagPayment(
  deps: ReviewWriterDeps,
  ctx: ReviewWriteCtx,
  req: { paymentId: string; reason?: string | null },
): Promise<PaymentReviewFlagResult> {
  assertReasonGiven(req.reason);
  return setFlag(
    deps,
    ctx,
    req.paymentId,
    (req.reason as string).trim().slice(0, AUDIT_REASON_MAX),
  );
}

/** "Clear flag". */
export function clearPaymentFlag(
  deps: ReviewWriterDeps,
  ctx: ReviewWriteCtx,
  req: { paymentId: string },
): Promise<PaymentReviewFlagResult> {
  return setFlag(deps, ctx, req.paymentId, null);
}
