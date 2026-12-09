import { BadRequestException } from "@nestjs/common";
import { Prisma, PaymentMethod, PaymentStatus } from "@prisma/client";
import type { PrismaService } from "../prisma/prisma.service";
import { DEDUPE_STATUSES, fromCents, roundMoney, toCents } from "@routeflow/pricing";
import { MAX_FOLLOW_UP_PAGE } from "../collections/follow-up-worklist";
import { filterAvailableAdvances } from "../customers/available-credit";
import {
  findExistingDuplicate,
  groupExcessAdvances,
  normalizePaymentRef,
} from "../invoices/payment-ref-dedupe";
import type { PaymentReviewCategory } from "../invoices/payment-review-categories";
import { readReceivables, type ReceivablesScope } from "../receivables/receivables-reader";

/**
 * W-1491 PR-1: the payment review reader. ONE category per query, for ONE tenant, READ ONLY: it writes nothing and
 * imports no payment writer (it lives outside `collections/` for that reason). The six categories are the code list in
 * `invoices/payment-review-categories.ts`; what each one means:
 *   - UNAPPLIED: an AVAILABLE advance that still has a balance (money received, not yet applied to an invoice); an
 *     advance from a DRAFT, PENDING or VOID source payment is left out, via `filterAvailableAdvances` (B1385);
 *   - OVERPAID: DEFERRED (400): it needs a reader that does not clamp overpaid rows (owner call on the ratchet);
 *   - POSSIBLE_DUPLICATE: two or more payment events (a split payment shares one `paymentGroupId`) of the same customer,
 *     method, amount and `normalizePaymentRef` reference, none void, walk-ins skipped (the writers' own repeat rule);
 *   - STALE_DRAFT: a DRAFT payment created more than `STALE_DRAFT_DAYS` ago;
 *   - UNCLEARED_CHEQUE: a CHECK still RECORDED or DEPOSITED whose printed date (else paid date) is at least
 *     `UNCLEARED_CHEQUE_DAYS` ago (a post-dated cheque not yet due is not late);
 *   - DISPUTED: a payment with `disputedAt` set. A flag only: a disputed payment still counts in every balance.
 * Balances come from `readReceivables` (never re-derived): a payment row carries its invoice's owing balance (0 when the
 * invoice owes nothing). Every query is scoped by the tenant id (an invoice payment through its invoice, as legacy rows
 * can carry a null `tenantId`). The request's tenant context is checked like the receivables reader's.
 */

/** OVERPAID needs a reader that does not clamp overpaid rows (owner call on the receivables-reader ratchet). */
export const OVERPAID_DEFERRED = "the OVERPAID category is not yet supported";
export const MAX_PAYMENT_REVIEW_PAGE = MAX_FOLLOW_UP_PAGE;
export const DEFAULT_PAYMENT_REVIEW_PAGE = MAX_FOLLOW_UP_PAGE;
export const STALE_DRAFT_DAYS = 7;
export const UNCLEARED_CHEQUE_DAYS = 14;
const DAY_MS = 86_400_000;

export interface PaymentReviewRow {
  category: PaymentReviewCategory;
  kind: "PAYMENT" | "ADVANCE";
  id: string;
  customerId: string;
  invoiceId: string | null;
  invoiceNumber: string | null;
  /** Money, rounded to cents: the payment, the advance's open balance, or the overpaid excess. */
  amount: number;
  method: string | null;
  reference: string | null;
  /** The date staff read it by: paid date, advance received date, or the invoice's issue date. */
  date: Date;
  /** The invoice's owing balance from `readReceivables` (0 when it owes nothing). Null for an advance. */
  invoiceBalance: number | null;
  reason: string | null;
}

export interface PaymentReviewPage {
  category: PaymentReviewCategory;
  rows: PaymentReviewRow[];
  hasMore: boolean;
}

export type PaymentReviewDb = Pick<
  PrismaService,
  "invoicePayment" | "advancePayment" | "$queryRaw" | "$executeRaw"
>;

export interface PaymentReviewDeps {
  db: PaymentReviewDb;
  /** The request's tenant context (a request path), or null on a cron or system path (the reader's rule). */
  tenantContext: ReceivablesScope["tenantContext"];
}

export interface PaymentReviewOpts {
  timeZone?: string | null;
  limit?: number;
  offset?: number;
  now?: Date;
}

const num = (v: Prisma.Decimal | string | number | null | undefined): number =>
  roundMoney(Number(v ?? 0));

const PAYMENT_SELECT = {
  id: true,
  invoiceId: true,
  amount: true,
  method: true,
  reference: true,
  paidAt: true,
  paymentGroupId: true,
  disputeReason: true,
  invoice: { select: { invoiceNumber: true, customerId: true } },
} satisfies Prisma.InvoicePaymentSelect;

type PaymentRecord = Prisma.InvoicePaymentGetPayload<{ select: typeof PAYMENT_SELECT }>;

export async function readPaymentReview(
  deps: PaymentReviewDeps,
  tenantId: string,
  category: PaymentReviewCategory,
  opts: PaymentReviewOpts = {},
): Promise<PaymentReviewPage> {
  if (!tenantId) throw new Error("the payment review needs a tenant id (never an unscoped read)");
  const requestTenant = deps.tenantContext?.getOrNull() ?? null;
  if (requestTenant && requestTenant !== tenantId)
    throw new Error("readPaymentReview: the tenant id differs from the request's tenant");
  const limit = Math.min(
    Math.max(1, Math.floor(opts.limit ?? DEFAULT_PAYMENT_REVIEW_PAGE)),
    MAX_PAYMENT_REVIEW_PAGE,
  );
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const now = opts.now ?? new Date();
  const page = { skip: offset, take: limit + 1 };
  const byPaidDate = [{ paidAt: "desc" as const }, { id: "asc" as const }];
  const ofTenant = { invoice: { tenantId } };

  if (category === "OVERPAID") throw new BadRequestException(OVERPAID_DEFERRED);
  let rows: PaymentReviewRow[];
  if (category === "UNAPPLIED") {
    // B1385: only AVAILABLE advances (the one predicate, `filterAvailableAdvances`), filtered BEFORE paging by
    // reading batches until a page and one more survive, so page sizes and `hasMore` stay honest.
    const advances: Awaited<ReturnType<typeof deps.db.advancePayment.findMany>> = [];
    const batch = Math.max(limit + 1, 50);
    const need = offset + limit + 1;
    for (let skip = 0; advances.length < need; skip += batch) {
      const chunk = await deps.db.advancePayment.findMany({
        where: { tenantId, balance: { gt: 0 } },
        orderBy: [{ receivedAt: "desc" }, { id: "asc" }],
        skip,
        take: batch,
      });
      advances.push(...(await filterAvailableAdvances(deps.db, chunk)));
      if (chunk.length < batch) break;
    }
    advances.splice(0, offset);
    rows = advances.map((a) => ({
      category,
      kind: "ADVANCE",
      id: a.id,
      customerId: a.customerId,
      invoiceId: null,
      invoiceNumber: null,
      amount: num(a.balance),
      method: a.method,
      reference: a.reference,
      date: a.receivedAt,
      invoiceBalance: null,
      reason: null,
    }));
  } else {
    let records: PaymentRecord[];
    if (category === "DISPUTED") {
      records = await deps.db.invoicePayment.findMany({
        where: { ...ofTenant, disputedAt: { not: null } },
        select: PAYMENT_SELECT,
        orderBy: byPaidDate,
        ...page,
      });
    } else if (category === "STALE_DRAFT") {
      records = await deps.db.invoicePayment.findMany({
        where: {
          ...ofTenant,
          status: PaymentStatus.DRAFT,
          createdAt: { lte: new Date(now.getTime() - STALE_DRAFT_DAYS * DAY_MS) },
        },
        select: PAYMENT_SELECT,
        orderBy: byPaidDate,
        ...page,
      });
    } else if (category === "UNCLEARED_CHEQUE") {
      const cutoff = new Date(now.getTime() - UNCLEARED_CHEQUE_DAYS * DAY_MS);
      records = await deps.db.invoicePayment.findMany({
        where: {
          ...ofTenant,
          method: PaymentMethod.CHECK,
          status: { in: [...DEDUPE_STATUSES] },
          checkStatus: { in: ["RECORDED", "DEPOSITED"] },
          OR: [{ checkDate: { lte: cutoff } }, { checkDate: null, paidAt: { lte: cutoff } }],
        },
        select: PAYMENT_SELECT,
        orderBy: byPaidDate,
        ...page,
      });
    } else {
      records = (await duplicates(deps.db, tenantId, offset + limit + 1)).slice(
        offset,
        offset + limit + 1,
      );
    }
    const { rows: owing } = await readReceivables(deps.db, {
      tenantId,
      now,
      zone: opts.timeZone ?? null,
      tenantContext: deps.tenantContext,
    });
    const balances = new Map(owing.map((r) => [r.invoiceId, r.balance]));
    rows = records.map((p) => ({
      category,
      kind: "PAYMENT",
      id: p.id,
      customerId: p.invoice.customerId,
      invoiceId: p.invoiceId,
      invoiceNumber: p.invoice.invoiceNumber,
      amount: num(p.amount),
      method: p.method,
      reference: p.reference,
      date: p.paidAt,
      invoiceBalance: balances.get(p.invoiceId) ?? 0,
      reason: p.disputeReason ?? null,
    }));
  }
  return { category, rows: rows.slice(0, limit), hasMore: rows.length > limit };
}

/**
 * POSSIBLE_DUPLICATE: the payments the writers' own repeat rule would refuse (`findExistingDuplicate`, the ONE rule:
 * same customer, method, amount and normalised reference; a group's excess advance and an advance on either side count;
 * walk-ins are never deduped). A cheap shortlist (a customer + method + reference seen on two or more payments or
 * advances) narrows the read, then each shortlisted event is judged by the writers' function itself, never a copy.
 * Stops once `need` payments are flagged (a page and one more).
 */
async function duplicates(
  db: PaymentReviewDb,
  tenantId: string,
  need: number,
): Promise<PaymentRecord[]> {
  const identified = { OR: [{ isWalkIn: null }, { isWalkIn: false }] };
  const candidates = await db.invoicePayment.findMany({
    where: {
      invoice: { tenantId, customer: identified },
      reference: { not: null },
      status: { in: [...DEDUPE_STATUSES] },
      method: { notIn: [PaymentMethod.CREDIT_NOTE, PaymentMethod.ADVANCE] },
    },
    select: PAYMENT_SELECT,
    orderBy: [{ paidAt: "desc" }, { id: "asc" }],
  });
  const advances = await db.advancePayment.findMany({
    where: { tenantId, reference: { not: null }, customer: identified },
    select: { customerId: true, method: true, reference: true },
  });
  const keyOf = (customerId: string, method: string, ref: string | null) =>
    ref ? `${customerId}:${method}:${ref}` : null;
  // shortlist: events (a group is one) and advances per customer + method + reference
  const seen = new Map<string, number>();
  const eventKeys = new Set<string>();
  const events: Array<{ key: string; rows: PaymentRecord[] }> = [];
  const byEvent = new Map<string, { key: string; rows: PaymentRecord[] }>();
  for (const p of candidates) {
    const key = keyOf(p.invoice.customerId, p.method, normalizePaymentRef(p.reference));
    if (!key) continue;
    const eventId = p.paymentGroupId ?? p.id;
    const e = byEvent.get(eventId);
    if (e) e.rows.push(p);
    else {
      const created = { key, rows: [p] };
      byEvent.set(eventId, created);
      events.push(created);
      seen.set(key, (seen.get(key) ?? 0) + 1);
      eventKeys.add(key);
    }
  }
  for (const a of advances) {
    const key = keyOf(a.customerId, a.method, normalizePaymentRef(a.reference));
    if (key && eventKeys.has(key)) seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const flagged = new Set<string>();
  for (const e of events) {
    if (flagged.size >= need) break;
    if ((seen.get(e.key) ?? 0) < 2) continue;
    const first = e.rows[0];
    const groupId = first.paymentGroupId ?? undefined;
    const own = groupId
      ? await groupExcessAdvances(db, {
          customerId: first.invoice.customerId,
          method: first.method,
          normRef: normalizePaymentRef(first.reference),
          groupId,
        })
      : [];
    const cents =
      e.rows.reduce((sum, r) => sum + toCents(Number(r.amount)), 0) +
      own.reduce((sum, a) => sum + a.cents, 0);
    const { existing } = await findExistingDuplicate(db, {
      customerId: first.invoice.customerId,
      method: first.method,
      norm: normalizePaymentRef(first.reference) as string,
      amount: fromCents(cents),
      attempt: { ids: new Set([...e.rows.map((r) => r.id), ...own.map((a) => a.id)]) },
      groupId,
    });
    if (existing) for (const r of e.rows) flagged.add(r.id);
  }
  return candidates.filter((p) => flagged.has(p.id));
}
