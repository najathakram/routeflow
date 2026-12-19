import { CollectionEntryKind, Prisma } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import type { AgingBucket } from "@routeflow/pricing";
import type { FollowUpPage, FollowUpRow } from "@routeflow/types/api/follow-up";
import type {
  CollectionEntryKindValue,
  CollectionOutcomeValue,
  ContactChannelValue,
} from "@routeflow/types/api/enums";
import { addCalendarDays, calendarDateFromIso, tenantTodayDay } from "../common/calendar-date";
import { pendingAmountOf } from "../invoices/invoice-pending-amount";
import type { RawSqlDb } from "../invoices/invoice-balance-sql";
import {
  readReceivables,
  type ReceivableRow,
  type ReceivablesScope,
} from "../receivables/receivables-reader";
import type { PolicyService } from "../policy/policy.service";
import { FOLLOW_UP_DAILY_BATCH_VALUES } from "../policy/policy-registry";

/**
 * W-1490 PR-A1: the Follow up worklist reader. The tenant's OVERDUE invoices that still owe, in the order staff chase
 * them, read through the one receivables reader (`readReceivables`, SA-1551: it owns the confirmed balance and the
 * tenant-day overdue days) and ordered by a pure function:
 *   1. how late: over 90 days, then 61-90, then 31-60, then 1-30 (the reader's aging buckets, one source);
 *   2. the higher open balance first;
 *   3. the older due date first;
 *   4. the id (a stable page order).
 * Read only. It never writes an invoice or a payment; money answers open the existing payment flows (the structural
 * pin in PR-B keeps `collections/` that way). Amendment 1 (decision.md): no balance SQL of its own.
 */

/** Oldest bucket first. `current` is not overdue and never reaches the list. */
const BUCKET_RANK: Record<AgingBucket, number> = { b4: 4, b3: 3, b2: 2, b1: 1, current: 0 };

/** The overdue, still-owing rows of a receivables read, in chase order (pure; ties end on the invoice id). */
export function followUpOrder(rows: readonly ReceivableRow[]): ReceivableRow[] {
  return rows
    .filter((r) => r.kind === "OWED" && r.dueDate !== null && r.daysPastDue > 0 && r.balance > 0)
    .sort(
      (a, b) =>
        BUCKET_RANK[b.bucket ?? "current"] - BUCKET_RANK[a.bucket ?? "current"] ||
        b.balance - a.balance ||
        (a.dueDate as Date).getTime() - (b.dueDate as Date).getTime() ||
        (a.invoiceId < b.invoiceId ? -1 : a.invoiceId > b.invoiceId ? 1 : 0),
    );
}

/** W-2355: the entry kinds that count as a staff check on an invoice. Undo kinds and account-level entries (no invoice) never do. */
export const REVIEW_KINDS: readonly CollectionEntryKind[] = [
  CollectionEntryKind.ANSWER,
  CollectionEntryKind.CONTACT,
  CollectionEntryKind.PROMISE,
  CollectionEntryKind.DISPUTE_OPENED,
  CollectionEntryKind.DISPUTE_RESOLVED,
];

/** W-2355: what the review order reads per invoice: its latest check and the hold on its state row (days are tenant days). */
export interface ReviewState {
  touchAt: Date | null;
  snoozedThrough: string | null;
  lastAt: Date | null;
}

/** A hold that has ended and nothing touched the row since the answer that set it. */
export function isBackToday(s: ReviewState | undefined, today: string): boolean {
  return (
    !!s &&
    s.snoozedThrough !== null &&
    s.snoozedThrough < today &&
    (s.touchAt === null || (s.lastAt !== null && s.touchAt.getTime() <= s.lastAt.getTime()))
  );
}

/**
 * W-2355: the Overdue lens, a stable re-sort of `followUpOrder`'s output by review state: back today (soonest back
 * first), never checked, then checked longest ago. Inside a tier the chase order stands.
 */
export function reviewOrder<T extends { invoiceId: string }>(
  rows: readonly T[],
  review: ReadonlyMap<string, ReviewState>,
  today: string,
): T[] {
  const tier = (r: T) =>
    isBackToday(review.get(r.invoiceId), today) ? 0 : review.get(r.invoiceId)?.touchAt ? 2 : 1;
  const stamp = (r: T) => review.get(r.invoiceId)?.touchAt?.getTime() ?? 0;
  const through = (r: T) => review.get(r.invoiceId)?.snoozedThrough ?? "";
  return [...rows].sort((a, b) => {
    const t = tier(a) - tier(b);
    if (t !== 0) return t;
    return tier(a) === 0
      ? through(a).localeCompare(through(b))
      : tier(a) === 2
        ? stamp(a) - stamp(b)
        : 0;
  });
}

const dayAfter = (day: string): string =>
  calendarDateFromIso(addCalendarDays(new Date(`${day}T00:00:00.000Z`), 1));

/** The row's `lastReview`: the tenant-local day of the latest check (never a UTC slice), who and what. */
function lastReviewOf(
  t:
    | {
        at: Date;
        kind: string;
        outcome: string | null;
        username: string | null;
        userId: string | null;
      }
    | undefined,
  zone: string | null | undefined,
): FollowUpRow["lastReview"] {
  if (!t) return null;
  return {
    on: tenantTodayDay(zone, t.at),
    kind: t.kind as CollectionEntryKindValue,
    outcome: t.outcome as CollectionOutcomeValue | null,
    by: t.userId === null ? SUPPORT_SENDER : t.username,
  };
}

/** The longest page a caller may ask for (the largest daily batch). */
export const MAX_FOLLOW_UP_PAGE = 50;

export type { FollowUpRow, FollowUpPage };

/** The tenant's daily batch: the policy value when it is one of the offered sizes, else today's 10. */
async function dailyBatch(
  policies: Pick<PolicyService, "resolve">,
  tenantId: string,
): Promise<number> {
  const raw: unknown = await policies.resolve(tenantId, "invoicing.followUpDailyBatch");
  return (FOLLOW_UP_DAILY_BATCH_VALUES as readonly unknown[]).includes(raw) ? (raw as number) : 10;
}

/** One read of two text columns as a map (rows with either empty are skipped): the collector and opener lookups. */
async function readPairs(
  db: RawSqlDb,
  sql: Prisma.Sql,
  key: string,
  value: string,
): Promise<Map<string, string>> {
  const rows = (await db.$queryRaw(sql)) as Array<Record<string, string | null | undefined>>;
  const out = new Map<string, string>();
  for (const r of rows) if (r[key] && r[value]) out.set(r[key] as string, r[value] as string);
  return out;
}

/** The `by` of a contact with no sender user (a send made inside a support session). */
export const SUPPORT_SENDER = "RouteFlow support";

/** W-1986 / W-1493 PR-3: each customer's latest CONTACT (when, who, channel): one read, scoped to the tenant (the user name join too). */
export async function lastContactsOf(
  db: RawSqlDb,
  tenantId: string,
  customerIds: string[],
): Promise<Map<string, NonNullable<FollowUpRow["lastContact"]>>> {
  const out = new Map<string, NonNullable<FollowUpRow["lastContact"]>>();
  const found = (await db.$queryRaw(
    Prisma.sql`SELECT DISTINCT ON (e."customerId") e."customerId", e."invoiceId", e."createdAt", e."channel", e."userId", u."username" FROM "CollectionEntry" e LEFT JOIN "User" u ON u."id" = e."userId" AND u."tenantId" = ${tenantId} WHERE e."tenantId" = ${tenantId} AND e."kind" = 'CONTACT' AND e."customerId" = ANY(${customerIds}::text[]) ORDER BY e."customerId", e."createdAt" DESC, e."id" DESC`,
  )) as Array<{
    customerId: string;
    invoiceId: string | null;
    createdAt: Date;
    channel: string | null;
    username: string | null;
    userId: string | null;
  }>;
  for (const c of found)
    if (c.customerId)
      out.set(c.customerId, {
        at: c.createdAt.toISOString(),
        by: c.userId === null ? SUPPORT_SENDER : c.username,
        byId: c.userId,
        invoiceId: c.invoiceId ?? null,
        channel: c.channel as ContactChannelValue | null,
      });
  return out;
}

export async function followUpWorklist(
  deps: {
    db: RawSqlDb;
    policies: Pick<PolicyService, "resolve">;
    /** The request's tenant context (a request path), or null on a cron or system path (the reader's rule). */
    tenantContext: ReceivablesScope["tenantContext"];
  },
  tenantId: string,
  opts: {
    timeZone?: string | null;
    limit?: number;
    offset?: number;
    now?: Date;
    /** W-1983: list the invoices a live promise holds off the list instead of the rest. */
    promised?: boolean;
    /** W-1984: list the invoices an open dispute holds off the list instead of the rest (oldest dispute first). */
    disputed?: boolean;
    /** W-2355: list the invoices a live Review later hold keeps off Overdue instead of the rest (soonest back first). */
    snoozed?: boolean;
    /** W-1985: only this collector's customers: a staff user id or "unassigned" (the controller turns "me" into the id). */
    collector?: string;
  } = {},
): Promise<FollowUpPage> {
  if (!tenantId)
    throw new Error("the follow-up worklist needs a tenant id (never an unscoped read)");
  const batch = await dailyBatch(deps.policies, tenantId);
  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? batch)), MAX_FOLLOW_UP_PAGE);
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));

  const { rows: read } = await readReceivables(deps.db, {
    tenantId,
    now: opts.now ?? new Date(),
    zone: opts.timeZone ?? null,
    tenantContext: deps.tenantContext,
  });

  // W-1983: a live promise (its date today or later, the tenant's day) holds the invoice off the list; once the date
  // has passed the invoice is back, flagged missed. One tenant-scoped read, bound to the invoices in hand.
  const today = tenantTodayDay(opts.timeZone ?? null, opts.now);
  const candidates = followUpOrder(read);
  const promises = new Map<string, { amount: number; date: string }>();
  // W-1984: an open dispute (same state row) wins over a promise: the invoice is listed under Disputed only.
  const disputes = new Map<string, { reason: string; openedAt: string }>();
  // W-2355: the hold on each state row, and the latest staff check per invoice (one read over the candidates).
  const holds = new Map<string, { through: string; lastAt: Date | null }>();
  const touches = new Map<
    string,
    {
      at: Date;
      kind: string;
      outcome: string | null;
      username: string | null;
      userId: string | null;
    }
  >();
  if (candidates.length) {
    const promised = (await deps.db.$queryRaw(
      Prisma.sql`SELECT "invoiceId", "promiseAmount", "promiseDate", "disputeOpenedAt", "disputeReason", "snoozedThrough", "lastAt" FROM "InvoiceFollowUpState" WHERE "tenantId" = ${tenantId} AND ("promiseDate" IS NOT NULL OR "disputeOpenedAt" IS NOT NULL OR "snoozedThrough" IS NOT NULL OR "lastOutcome" IS NOT NULL) AND "invoiceId" = ANY(${candidates.map((r) => r.invoiceId)}::text[])`,
    )) as Array<{
      invoiceId?: string;
      promiseAmount?: unknown;
      promiseDate?: Date | null;
      disputeOpenedAt?: Date | null;
      disputeReason?: string | null;
      snoozedThrough?: Date | null;
      lastAt?: Date | null;
    }>;
    for (const p of promised) {
      if (!p.invoiceId) continue;
      if (p.snoozedThrough)
        holds.set(p.invoiceId, {
          through: calendarDateFromIso(p.snoozedThrough),
          lastAt: p.lastAt ?? null,
        });
      if (p.promiseDate)
        promises.set(p.invoiceId, {
          amount: roundMoney(Number(p.promiseAmount)),
          date: p.promiseDate.toISOString().slice(0, 10),
        });
      if (p.disputeOpenedAt)
        disputes.set(p.invoiceId, {
          reason: p.disputeReason ?? "",
          openedAt: p.disputeOpenedAt.toISOString(),
        });
    }
    const found = (await deps.db.$queryRaw(
      Prisma.sql`SELECT DISTINCT ON (e."invoiceId") e."invoiceId", e."createdAt", e."kind", e."outcome", e."userId", u."username" FROM "CollectionEntry" e LEFT JOIN "User" u ON u."id" = e."userId" AND u."tenantId" = ${tenantId} WHERE e."tenantId" = ${tenantId} AND e."kind"::text IN (${Prisma.join([...REVIEW_KINDS])}) AND e."invoiceId" = ANY(${candidates.map((r) => r.invoiceId)}::text[]) ORDER BY e."invoiceId", e."createdAt" DESC, e."id" DESC`,
    )) as Array<{
      invoiceId?: string;
      createdAt: Date;
      kind: string;
      outcome: string | null;
      userId: string | null;
      username: string | null;
    }>;
    for (const t of found)
      if (t.invoiceId)
        touches.set(t.invoiceId, {
          at: t.createdAt,
          kind: t.kind,
          outcome: t.outcome,
          username: t.username,
          userId: t.userId,
        });
  }
  // W-1985: each customer's collector (one tenant-scoped read); no state row or a null collector = Unassigned.
  const collectors = candidates.length
    ? await readPairs(
        deps.db,
        Prisma.sql`SELECT "customerId", "collectorUserId" FROM "CustomerCollectionState" WHERE "tenantId" = ${tenantId} AND "collectorUserId" IS NOT NULL AND "customerId" = ANY(${[...new Set(candidates.map((r) => r.customerId))]}::text[])`,
        "customerId",
        "collectorUserId",
      )
    : new Map<string, string>();
  const byCollector = (r: ReceivableRow) =>
    !opts.collector ||
    (opts.collector === "unassigned"
      ? !collectors.has(r.customerId)
      : collectors.get(r.customerId) === opts.collector);
  const live = (id: string) => (promises.get(id)?.date ?? "") >= today;
  const liveHold = (id: string) => (holds.get(id)?.through ?? "") >= today;
  const earliest = (key: (id: string) => string) => (x: ReceivableRow, y: ReceivableRow) =>
    key(x.invoiceId).localeCompare(key(y.invoiceId));
  const reviewState = new Map<string, ReviewState>(
    candidates.map((r) => [
      r.invoiceId,
      {
        touchAt: touches.get(r.invoiceId)?.at ?? null,
        snoozedThrough: holds.get(r.invoiceId)?.through ?? null,
        lastAt: holds.get(r.invoiceId)?.lastAt ?? null,
      },
    ]),
  );
  const mine = candidates.filter(byCollector);
  // Lens precedence: open dispute, then live promise, then live hold, then Overdue.
  const ordered = opts.disputed
    ? mine
        .filter((r) => disputes.has(r.invoiceId))
        .sort(earliest((id) => disputes.get(id)?.openedAt ?? ""))
    : opts.promised
      ? mine
          .filter((r) => live(r.invoiceId) && !disputes.has(r.invoiceId))
          .sort(earliest((id) => promises.get(id)?.date ?? ""))
      : opts.snoozed
        ? mine
            .filter(
              (r) => liveHold(r.invoiceId) && !live(r.invoiceId) && !disputes.has(r.invoiceId),
            )
            .sort(earliest((id) => holds.get(id)?.through ?? ""))
        : reviewOrder(
            mine.filter(
              (r) => !live(r.invoiceId) && !liveHold(r.invoiceId) && !disputes.has(r.invoiceId),
            ),
            reviewState,
            today,
          );
  const page = ordered.slice(offset, offset + limit);

  // One read of the page's customer names (never per row).
  const ids = [...new Set(page.map((r) => r.customerId))];
  const names = new Map<string, string>();
  if (ids.length) {
    const found = (await deps.db.$queryRaw(
      Prisma.sql`SELECT "id", "businessName" FROM "Customer" WHERE "tenantId" = ${tenantId} AND "id" IN (${Prisma.join(ids)})`,
    )) as Array<{ id: string; businessName: string }>;
    for (const c of found) names.set(c.id, c.businessName);
  }

  // Display only: the page's PENDING payments by invoice id (as the list does; legacy rows may lack a tenantId), one read (never a balance, never subtracted).
  const pending = new Map<string, Array<{ amount: unknown; status: string }>>();
  if (page.length) {
    const found = (await deps.db.$queryRaw(
      Prisma.sql`SELECT "invoiceId", "amount", "status" FROM "InvoicePayment" WHERE "status" = 'PENDING' AND "invoiceId" IN (${Prisma.join(page.map((r) => r.invoiceId))})`,
    )) as Array<{ invoiceId?: string; amount: unknown; status: string }>;
    for (const p of found)
      if (p.invoiceId) pending.set(p.invoiceId, [...(pending.get(p.invoiceId) ?? []), p]);
  }

  // W-1984: who opened each dispute on the page: the latest DISPUTE_OPENED entry's user, one read (only when a dispute is listed).
  const disputedIds = page.filter((r) => disputes.has(r.invoiceId)).map((r) => r.invoiceId);
  const openers = disputedIds.length
    ? await readPairs(
        deps.db,
        Prisma.sql`SELECT DISTINCT ON (e."invoiceId") e."invoiceId", u."username" FROM "CollectionEntry" e LEFT JOIN "User" u ON u."id" = e."userId" AND u."tenantId" = ${tenantId} WHERE e."tenantId" = ${tenantId} AND e."kind" = 'DISPUTE_OPENED' AND e."invoiceId" = ANY(${disputedIds}::text[]) ORDER BY e."invoiceId", e."createdAt" DESC, e."id" DESC`,
        "invoiceId",
        "username",
      )
    : new Map<string, string>();

  // W-1986: each page customer's latest CONTACT (when, who, channel): one tenant-scoped read, only for the page.
  const lastContacts = ids.length ? await lastContactsOf(deps.db, tenantId, ids) : new Map();

  return {
    rows: page.map((r) => ({
      invoiceId: r.invoiceId,
      invoiceNumber: r.invoiceNumber || null,
      customerId: r.customerId,
      customerName: names.get(r.customerId) ?? "",
      collectorUserId: collectors.get(r.customerId) ?? null,
      lastContact: lastContacts.get(r.customerId) ?? null,
      dueDate: (r.dueDate as Date).toISOString().slice(0, 10),
      balanceDue: roundMoney(r.balance),
      pendingAmount: pendingAmountOf(pending.get(r.invoiceId)),
      daysOverdue: r.daysPastDue,
      promise: promises.has(r.invoiceId)
        ? {
            ...(promises.get(r.invoiceId) as { amount: number; date: string }),
            missed: !live(r.invoiceId),
          }
        : null,
      dispute: disputes.has(r.invoiceId)
        ? {
            ...(disputes.get(r.invoiceId) as { reason: string; openedAt: string }),
            by: openers.get(r.invoiceId) ?? null,
          }
        : null,
      snooze: liveHold(r.invoiceId)
        ? { backOn: dayAfter(holds.get(r.invoiceId)?.through ?? today) }
        : null,
      backToday:
        !opts.disputed &&
        !opts.promised &&
        !opts.snoozed &&
        isBackToday(reviewState.get(r.invoiceId), today),
      lastReview: lastReviewOf(touches.get(r.invoiceId), opts.timeZone),
    })),
    batch,
    hasMore: ordered.length > offset + limit,
  };
}
