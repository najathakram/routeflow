import { BadRequestException } from "@nestjs/common";
import { Prisma, PaymentMethod, PaymentRecordedVia, PaymentStatus } from "@prisma/client";
import type { PrismaService } from "../prisma/prisma.service";
import { DEDUPE_STATUSES, fromCents, roundMoney, toCents } from "@routeflow/pricing";
import type {
  PaymentReviewFilters,
  PaymentReviewPage,
  PaymentReviewRow,
} from "@routeflow/types/api/payment-review";
import { collectedDayOf } from "../common/calendar-date";
import { MAX_FOLLOW_UP_PAGE } from "../collections/follow-up-worklist";
import { filterAvailableAdvances } from "../customers/available-credit";
import { customerNames } from "../invoices/invoice-moved-from";
import {
  duplicateShortlistKey,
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

export type { PaymentReviewPage, PaymentReviewRow };

export type PaymentReviewDb = Pick<
  PrismaService,
  | "invoicePayment"
  | "advancePayment"
  | "paymentReviewDismissal"
  | "customer"
  | "auditLog"
  | "$queryRaw"
  | "$executeRaw"
>;

/**
 * "From an import" (never "all imported money": `recordedVia` is null on rows before K2a): an advance carries the
 * opening marker or was recorded by an import; a payment was recorded by an import or sits on an imported invoice.
 */
export function importedReviewWhere(kind: "ADVANCE"): Prisma.AdvancePaymentWhereInput;
export function importedReviewWhere(kind: "PAYMENT"): Prisma.InvoicePaymentWhereInput;
export function importedReviewWhere(kind: "ADVANCE" | "PAYMENT") {
  const IMPORT = PaymentRecordedVia.IMPORT;
  return kind === "ADVANCE"
    ? { OR: [{ legacyDocumentId: { not: null } }, { recordedVia: IMPORT }] }
    : { OR: [{ recordedVia: IMPORT }, { invoice: { legacyDocumentId: { not: null } } }] };
}

export interface PaymentReviewDeps {
  db: PaymentReviewDb;
  /** The request's tenant context (a request path), or null on a cron or system path (the reader's rule). */
  tenantContext: ReceivablesScope["tenantContext"];
}

export interface PaymentReviewOpts extends PaymentReviewFilters {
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

/** The narrow shortlist read of `duplicates()`: only what the shortlist, the judge and the group key use. */
const DUP_SELECT = {
  id: true,
  method: true,
  reference: true,
  amount: true,
  paidAt: true,
  paymentGroupId: true,
  invoice: { select: { customerId: true } },
} satisfies Prisma.InvoicePaymentSelect;

type DupRecord = Prisma.InvoicePaymentGetPayload<{ select: typeof DUP_SELECT }>;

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
  const { customerId, imported, checked } = opts;
  const zone = opts.timeZone ?? null;
  // W-1491 P2 (D7): rows staff marked "Checked, keep it" are hidden before paging (`checked` lists only those). The
  // mark's own tenantId is in the filter, so another tenant's mark never hides this tenant's row.
  const marked = (c: PaymentReviewCategory) => {
    const mark = { tenantId, category: c };
    return { reviewDismissals: checked ? { some: mark } : { none: mark } };
  };
  // the filters, one shape per table (D2); a payment's tenant runs through its invoice (legacy rows lack a tenantId)
  const ofTenant = {
    invoice: { tenantId, ...(customerId ? { customerId } : {}) },
    ...(imported ? { AND: [importedReviewWhere("PAYMENT")] } : {}),
  };
  // ONE scoped receivables read per page (D2): the rows' invoice balances and what each customer owes.
  const readOwing = (customerIds: readonly string[]) =>
    readReceivables(deps.db, {
      tenantId,
      now,
      zone,
      customerIds,
      tenantContext: deps.tenantContext,
    });

  if (category === "OVERPAID") throw new BadRequestException(OVERPAID_DEFERRED);
  let rows: PaymentReviewRow[];
  let owes: Record<string, { owed: number }> = {};
  const groupKeys = new Map<string, string>();
  if (category === "UNAPPLIED") {
    // D3: an advance is listed only when its customer owes (the OWED set `planPayment` plans onto): ONE receivables
    // read bound to the customers holding an advance, then the advance query keeps those customers only.
    const held: Prisma.AdvancePaymentWhereInput = {
      tenantId,
      balance: { gt: 0 },
      ...marked("UNAPPLIED"),
      ...(customerId ? { customerId } : {}),
      ...(imported ? { AND: [importedReviewWhere("ADVANCE")] } : {}),
    };
    const holders = await deps.db.advancePayment.groupBy({ by: ["customerId"], where: held });
    const { rows: owing, summary } = await readOwing(holders.map((h) => h.customerId));
    owes = summary.byCustomer;
    const owingIds = [...new Set(owing.filter((r) => r.kind === "OWED").map((r) => r.customerId))];
    // B1385: only AVAILABLE advances (the one predicate, `filterAvailableAdvances`), filtered BEFORE paging by
    // reading batches until a page and one more survive, so page sizes and `hasMore` stay honest.
    const advances: Awaited<ReturnType<typeof deps.db.advancePayment.findMany>> = [];
    const batch = Math.max(limit + 1, 50);
    const need = offset + limit + 1;
    for (let skip = 0; owingIds.length && advances.length < need; skip += batch) {
      const chunk = await deps.db.advancePayment.findMany({
        where: { ...held, customerId: { in: owingIds } },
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
      customerName: "",
      customerOwes: 0,
      invoiceId: null,
      invoiceNumber: null,
      amount: num(a.balance),
      method: a.method,
      reference: a.reference,
      date: a.receivedAt.toISOString(),
      invoiceBalance: null,
      reason: null,
    }));
  } else {
    let records: PaymentRecord[];
    if (category === "DISPUTED") {
      // a flag is cleared with Clear flag, never marked "kept", so "Show checked" has nothing to list here
      records = checked
        ? []
        : await deps.db.invoicePayment.findMany({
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
          ...marked("STALE_DRAFT"),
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
          ...marked("UNCLEARED_CHEQUE"),
          OR: [{ checkDate: { lte: cutoff } }, { checkDate: null, paidAt: { lte: cutoff } }],
        },
        select: PAYMENT_SELECT,
        orderBy: byPaidDate,
        ...page,
      });
    } else {
      const found = await duplicates(deps.db, tenantId, offset + limit + 1, opts);
      records = found.records.slice(offset, offset + limit + 1);
      for (const [id, key] of found.keys) groupKeys.set(id, key);
    }
    const { rows: owing, summary } = await readOwing([
      ...new Set(records.map((p) => p.invoice.customerId)),
    ]);
    owes = summary.byCustomer;
    const balances = new Map(owing.map((r) => [r.invoiceId, r.balance]));
    rows = records.map((p) => ({
      category,
      kind: "PAYMENT",
      id: p.id,
      customerId: p.invoice.customerId,
      customerName: "",
      customerOwes: 0,
      invoiceId: p.invoiceId,
      invoiceNumber: p.invoice.invoiceNumber,
      amount: num(p.amount),
      method: p.method,
      reference: p.reference,
      date: p.paidAt.toISOString(),
      invoiceBalance: balances.get(p.invoiceId) ?? 0,
      reason: p.disputeReason ?? null,
      ...(groupKeys.has(p.id) ? { groupKey: groupKeys.get(p.id) } : {}),
    }));
  }
  // one read of the page's customer names (never per row)
  const shown = rows.slice(0, limit);
  const names = await customerNames(
    deps.db,
    tenantId,
    shown.map((r) => r.customerId),
  );
  for (const r of shown) {
    r.customerName = names.get(r.customerId) ?? "";
    r.customerOwes = owes[r.customerId]?.owed ?? 0;
  }
  return { category, rows: shown, hasMore: rows.length > limit };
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
  { customerId, imported, timeZone, checked }: PaymentReviewOpts,
): Promise<{ records: PaymentRecord[]; keys: Map<string, string> }> {
  // W-1491 P2 (D7): the marked payment ids, read once; an event with a marked leg is hidden BEFORE the `need` count
  // (or, with `checked`, the only ones shown). Pairs are still judged together, so a mark never hides the partner.
  const markedIds = new Set(
    (
      await db.paymentReviewDismissal.findMany({
        where: { tenantId, category: "POSSIBLE_DUPLICATE", paymentId: { not: null } },
        select: { paymentId: true },
      })
    ).map((m) => m.paymentId),
  );
  const identified = { OR: [{ isWalkIn: null }, { isWalkIn: false }] };
  const shortlistWhere = {
    invoice: { tenantId, customer: identified, ...(customerId ? { customerId } : {}) },
    reference: { not: null },
    status: { in: [...DEDUPE_STATUSES] },
    method: { notIn: [PaymentMethod.CREDIT_NOTE, PaymentMethod.ADVANCE] },
  } satisfies Prisma.InvoicePaymentWhereInput;
  const candidates = await db.invoicePayment.findMany({
    where: shortlistWhere,
    select: DUP_SELECT,
    orderBy: [{ paidAt: "desc" }, { id: "asc" }],
  });
  // "From an import" judges the same shortlist (the partner may be a typed payment); only an imported event is shown
  const importedIds = imported
    ? new Set(
        (
          await db.invoicePayment.findMany({
            where: { ...shortlistWhere, AND: [importedReviewWhere("PAYMENT")] },
            select: { id: true },
          })
        ).map((r) => r.id),
      )
    : null;
  const advances = await db.advancePayment.findMany({
    where: {
      tenantId,
      reference: { not: null },
      customer: identified,
      ...(customerId ? { customerId } : {}),
    },
    select: { customerId: true, method: true, reference: true },
  });
  const keyOf = duplicateShortlistKey;
  // shortlist: events (a group is one) and advances per customer + method + reference
  const seen = new Map<string, number>();
  const eventKeys = new Set<string>();
  const events: Array<{ key: string; rows: DupRecord[] }> = [];
  const byEvent = new Map<string, { key: string; rows: DupRecord[] }>();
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
  const keys = new Map<string, string>();
  for (const e of events) {
    if (flagged.size >= need) break;
    if ((seen.get(e.key) ?? 0) < 2) continue;
    if (importedIds && !e.rows.some((r) => importedIds.has(r.id))) continue;
    if (e.rows.some((r) => markedIds.has(r.id)) !== Boolean(checked)) continue;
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
    if (!existing) continue;
    // D4: the group key is the JUDGED match (the event's own cents) and its paid day, never the shortlist key
    const key = [e.key, cents, collectedDayOf(first.paidAt, timeZone ?? null)].join(":");
    for (const r of e.rows) {
      flagged.add(r.id);
      keys.set(r.id, key);
    }
  }
  if (!flagged.size) return { records: [], keys };
  const records = await db.invoicePayment.findMany({
    where: { id: { in: [...flagged] }, invoice: { tenantId } },
    select: PAYMENT_SELECT,
    orderBy: [{ paidAt: "desc" }, { id: "asc" }],
  });
  return { records, keys };
}
