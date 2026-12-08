import { Prisma, PaymentMethod, PaymentStatus, InvoiceStatus } from "@prisma/client";
import type { PrismaService } from "../prisma/prisma.service";
import { roundMoney } from "@routeflow/pricing";
import { confirmedPaidSql } from "../invoices/invoice-balance-sql";
import { OPEN_INVOICE_STATUSES } from "../invoices/invoice-status-sets";
import { normalizePaymentRef } from "../invoices/payment-ref-dedupe";
import type { PaymentReviewCategory } from "../invoices/payment-review-categories";
import { readReceivables, type ReceivablesScope } from "../receivables/receivables-reader";

/**
 * W-1491 PR-1: the payment review reader. ONE category per query, for ONE tenant, READ ONLY: it writes nothing and
 * imports no payment writer (it lives outside `collections/` for that reason). The six categories are the code list in
 * `invoices/payment-review-categories.ts`; what each one means:
 *   - UNAPPLIED: an advance that still has a balance (money received, not yet applied to an invoice);
 *   - OVERPAID: an issued invoice whose confirmed payments exceed its total (the excess is the row's amount);
 *   - POSSIBLE_DUPLICATE: two or more payment ATTEMPTS (a split payment shares one `paymentGroupId`) with the same
 *     method and the same `normalizePaymentRef` reference, none void (the writers' own repeat rule);
 *   - STALE_DRAFT: a DRAFT payment created more than `STALE_DRAFT_DAYS` ago;
 *   - UNCLEARED_CHEQUE: a CHECK still RECORDED or DEPOSITED whose printed date (else paid date) is at least
 *     `UNCLEARED_CHEQUE_DAYS` ago (a post-dated cheque not yet due is not late);
 *   - DISPUTED: a payment with `disputedAt` set. A flag only: a disputed payment still counts in every balance.
 * Balances come from `readReceivables` (never re-derived): a payment row carries its invoice's owing balance (0 when the
 * invoice owes nothing). Every query is scoped by the tenant id (an invoice payment through its invoice, as legacy rows
 * can carry a null `tenantId`). The request's tenant context is checked like the receivables reader's.
 */

export const MAX_PAYMENT_REVIEW_PAGE = 100;
export const DEFAULT_PAYMENT_REVIEW_PAGE = 50;
export const STALE_DRAFT_DAYS = 7;
export const UNCLEARED_CHEQUE_DAYS = 14;
const DAY_MS = 86_400_000;

export interface PaymentReviewRow {
  category: PaymentReviewCategory;
  /** An invoice payment, an advance, or (OVERPAID) the invoice itself. */
  kind: "PAYMENT" | "ADVANCE" | "INVOICE";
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
  } else if (category === "OVERPAID") {
    rows = await overpaidRows(deps.db, tenantId, offset, limit + 1);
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

/** Every payment of a repeated reference: two or more attempts, same method, same normalised reference, none void. */
async function duplicates(db: PaymentReviewDb, tenantId: string): Promise<PaymentRecord[]> {
  const candidates = await db.invoicePayment.findMany({
    where: {
      invoice: { tenantId },
      reference: { not: null },
      status: { not: PaymentStatus.VOID },
      method: { notIn: [PaymentMethod.CREDIT_NOTE, PaymentMethod.ADVANCE] },
    },
    select: PAYMENT_SELECT,
    orderBy: [{ paidAt: "desc" }, { id: "asc" }],
  });
  const groups = new Map<string, PaymentRecord[]>();
  for (const p of candidates) {
    const ref = normalizePaymentRef(p.reference);
    if (!ref) continue;
    const key = `${p.method}:${ref}`;
    groups.set(key, [...(groups.get(key) ?? []), p]);
  }
  const repeated = [...groups.values()].filter(
    (g) => new Set(g.map((p) => p.paymentGroupId ?? p.id)).size > 1,
  );
  const hit = new Set(repeated.flat().map((p) => p.id));
  return candidates.filter((p) => hit.has(p.id));
}

interface OverpaidSqlRow {
  id: string;
  invoiceNumber: string;
  customerId: string;
  issueDate: Date;
  excess: string;
}

async function overpaidRows(
  db: PaymentReviewDb,
  tenantId: string,
  offset: number,
  take: number,
): Promise<PaymentReviewRow[]> {
  const statuses = Prisma.join(
    [...OPEN_INVOICE_STATUSES, InvoiceStatus.PAID].map((s) => Prisma.sql`${s}::"InvoiceStatus"`),
  );
  const found = (await db.$queryRaw(
    Prisma.sql`SELECT "i"."id" AS "id", "i"."invoiceNumber" AS "invoiceNumber", "i"."customerId" AS "customerId",
        "i"."issueDate" AS "issueDate", ((${confirmedPaidSql("i")}) - "i"."total")::text AS "excess"
      FROM "Invoice" "i"
      WHERE "i"."tenantId" = ${tenantId} AND "i"."status" IN (${statuses})
        AND (${confirmedPaidSql("i")}) - "i"."total" > 0.005
      ORDER BY "i"."issueDate" DESC, "i"."id" ASC
      LIMIT ${take} OFFSET ${offset}`,
  )) as OverpaidSqlRow[];
  return found.map((r) => ({
    category: "OVERPAID" as const,
    kind: "INVOICE" as const,
    id: r.id,
    customerId: r.customerId,
    invoiceId: r.id,
    invoiceNumber: r.invoiceNumber,
    amount: num(r.excess),
    method: null,
    reference: null,
    date: r.issueDate,
    invoiceBalance: 0,
    reason: null,
  }));
}
