import { BadRequestException } from "@nestjs/common";
import { Prisma, PaymentMethod, PaymentStatus } from "@prisma/client";
import type { PrismaService } from "../prisma/prisma.service";
import { DEDUPE_STATUSES, roundMoney, toCents } from "@routeflow/pricing";
import { MAX_FOLLOW_UP_PAGE } from "../collections/follow-up-worklist";
import { normalizePaymentRef } from "../invoices/payment-ref-dedupe";
import type { PaymentReviewCategory } from "../invoices/payment-review-categories";
import { readReceivables, type ReceivablesScope } from "../receivables/receivables-reader";

/**
 * W-1491 PR-1: the payment review reader. ONE category per query, for ONE tenant, READ ONLY: it writes nothing and
 * imports no payment writer (it lives outside `collections/` for that reason). The six categories are the code list in
 * `invoices/payment-review-categories.ts`; what each one means:
 *   - UNAPPLIED: an advance that still has a balance (money received, not yet applied to an invoice);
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
    const advances = await deps.db.advancePayment.findMany({
      where: { tenantId, balance: { gt: 0 } },
      orderBy: [{ receivedAt: "desc" }, { id: "asc" }],
      ...page,
    });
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
          status: { not: PaymentStatus.VOID },
          checkStatus: { in: ["RECORDED", "DEPOSITED"] },
          OR: [{ checkDate: { lte: cutoff } }, { checkDate: null, paidAt: { lte: cutoff } }],
        },
        select: PAYMENT_SELECT,
        orderBy: byPaidDate,
        ...page,
      });
    } else {
      records = (await duplicates(deps.db, tenantId)).slice(offset, offset + limit + 1);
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
 * The payments the writers' own repeat rule would have asked about (`createPaymentRefGuard`): the SAME customer, method,
 * amount and normalised reference, among DEDUPE_STATUSES payments, a split payment's rows counted once as one event.
 * The shared walk-in identity is never deduped.
 */
async function duplicates(db: PaymentReviewDb, tenantId: string): Promise<PaymentRecord[]> {
  const candidates = await db.invoicePayment.findMany({
    where: {
      invoice: { tenantId, customer: { OR: [{ isWalkIn: null }, { isWalkIn: false }] } },
      reference: { not: null },
      status: { in: [...DEDUPE_STATUSES] },
      method: { notIn: [PaymentMethod.CREDIT_NOTE, PaymentMethod.ADVANCE] },
    },
    select: PAYMENT_SELECT,
    orderBy: [{ paidAt: "desc" }, { id: "asc" }],
  });
  // customer + method + normalised reference -> events (one per payment group, else one per row) with their cents
  const keys = new Map<string, Map<string, { cents: number; rows: PaymentRecord[] }>>();
  for (const p of candidates) {
    const ref = normalizePaymentRef(p.reference);
    if (!ref) continue;
    const key = `${p.invoice.customerId}:${p.method}:${ref}`;
    const events = keys.get(key) ?? new Map<string, { cents: number; rows: PaymentRecord[] }>();
    const eventKey = p.paymentGroupId ?? p.id;
    const e = events.get(eventKey) ?? { cents: 0, rows: [] };
    e.cents += toCents(Number(p.amount));
    e.rows.push(p);
    events.set(eventKey, e);
    keys.set(key, events);
  }
  const hit = new Set<string>();
  for (const events of keys.values()) {
    const byCents = new Map<number, Array<{ rows: PaymentRecord[] }>>();
    for (const e of events.values()) byCents.set(e.cents, [...(byCents.get(e.cents) ?? []), e]);
    for (const same of byCents.values())
      if (same.length > 1) for (const e of same) for (const r of e.rows) hit.add(r.id);
  }
  return candidates.filter((p) => hit.has(p.id));
}
