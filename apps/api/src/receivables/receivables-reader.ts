import { InternalServerErrorException, Logger } from "@nestjs/common";
import { InvoiceStatus, Prisma } from "@prisma/client";
import {
  AGING_INTERVAL_DAYS,
  agingBucketOf,
  summarizeReceivables,
  type AgingBucket,
  type ReceivableKind,
  type ReceivablesSummary,
} from "@routeflow/pricing";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { daysLateOn, startOfLocalDay, tenantTodayDay } from "../common/calendar-date";
import { POST_DELIVERY_ORDER_STATUSES } from "../common/terminal-order-statuses";
import { computeDepositFields } from "../invoices/deposit-fields";
import { confirmedBalance } from "../invoices/invoice-balance-classify";
import {
  balanceDueSql,
  confirmedPaidAtSql,
  confirmedPaidSql,
  type RawSqlDb,
  settledByCutSql,
  type ReceivablesAtCut,
} from "../invoices/invoice-balance-sql";
import { OPEN_INVOICE_STATUSES } from "../invoices/invoice-status-sets";
import { CONFIRMED_STATUS } from "../invoices/payment-predicates";

/**
 * SA-1551 (row 38): THE reader of a SET of invoices' receivables. Every "what is owed" question about more than one
 * invoice (aging, dashboards, statements, the customers list, tiles, buyer screens) is meant to come here (the
 * callers move in R2 to R4; `receivables-readers.inventory.spec.ts` pins them from R2). The per-invoice answer stays
 * `classifyInvoiceBalance`.
 *
 * - ONE SQL statement per call, tenant-scoped, every value bound: each invoice that still owes comes back as scalars
 *   (`total` and its Σ confirmed payments through `confirmedPaidSql`, the same expression as the `balanceDueSql`
 *   filter). No payment rows reach Node and no statement sums across invoices.
 * - The balance is `confirmedBalance` (clamped at 0); every total is `summarizeReceivables` in `@routeflow/pricing`.
 * - `now` and `zone` are captured once and bound; SQL never calls `NOW()`. Buckets are on the tenant's day.
 * - Kind follows the invoice status only: SENT / VIEWED / PARTIAL / OVERDUE are OWED; a DRAFT on a DELIVERED or REFUSED
 *   order, or with no order and `sentAt` set (issued, then reopened or unvoided, W-1552), is DELIVERED_NOT_INVOICED (the
 *   SA-1164 `RECEIVABLE_DRAFT_WHERE` set); every other DRAFT is OTHER_DRAFT.
 * - PENDING and DRAFT payments never lower a balance. Unapplied credit is never subtracted (SA-1197): it is its own
 *   read (`customers/available-credit.ts`), shown beside. `invoices/credit-exposure.ts` keeps its own basis (owner 11-30).
 * - `db` may be a transaction client, so a caller can read this and the credit in one snapshot.
 * - W-1475 S1: with `at`, the same question at a past moment (`receivablesAtSql`, the historical body). Without it, the
 *   body above, unchanged: today's figures never come from the historical body, so they cannot drift.
 */

/** Row lists page in memory after the one read, at most this many rows a page (the totals always read every row). */
export const RECEIVABLES_PAGE_MAX = 500;
/** At this many owing rows one log line is written per call: the trigger for a SQL-aggregate body (same signature). */
export const RECEIVABLES_ROWS_WARN = 50_000;

const logger = new Logger("ReceivablesReader");

export interface ReceivablesScope {
  tenantId: string;
  /** The instant "today" is judged at. Required: no default, so every caller states its clock. */
  now: Date;
  /** The tenant's IANA zone (`null` = UTC). Required: buckets are on the tenant's day. */
  zone: string | null;
  /** Narrow to these customers (one bound array, however many). An empty list reads nothing. */
  customerIds?: readonly string[];
  /** Row order, in SQL (never sorted in memory): by customer and due date (default), or newest issue date first. */
  order?: "due" | "issuedNewestFirst";
  /** The aging interval in days (30 by default). It moves bucket edges only, never a total. */
  intervalDays?: number;
  /**
   * The request's tenant context. Required, so no caller can skip the check by leaving it out: a request path passes
   * its context, and a request tenant that differs from `tenantId` throws; a cron or system path passes `null`.
   */
  tenantContext: { getOrNull(): string | null } | null;
  /**
   * W-1475 S1: what was owed at this instant, a local midnight in `zone` (the end of the statement's day), before `now`.
   * Absent = today's body, unchanged. Rows are aged on the statement's day (`receivablesAtCut(at, zone).day`).
   */
  at?: Date;
}

export interface ReceivableRow {
  invoiceId: string;
  invoiceNumber: string;
  customerId: string;
  kind: ReceivableKind;
  status: InvoiceStatus;
  total: number;
  confirmedPaid: number;
  balance: number;
  dueDate: Date | null;
  issueDate: Date;
  sentAt: Date | null;
  daysPastDue: number;
  bucket: AgingBucket | null;
  depositAmount: number | null;
  depositDueDate: Date | null;
  /** The deposit is past its due day and not yet covered by confirmed payments. Only an OWED row's can be (a DRAFT was never sent). */
  depositOverdue: boolean;
  expectedPaymentMethod: string | null;
  /** W-3459: the version these figures are of; today's body only, a past day never depends on it. */
  updatedAt: Date | null;
}

interface SqlRow {
  id: string;
  invoiceNumber: string;
  customerId: string;
  status: string;
  orderStatus: string | null;
  orderId: string | null;
  total: string;
  confirmedPaid: string;
  dueDate: Date | null;
  issueDate: Date;
  sentAt: Date | null;
  depositPercent: string | null;
  depositDueDate: Date | null;
  expectedPaymentMethod: string | null;
  updatedAt?: Date;
}

const OWED_STATUSES: readonly string[] = OPEN_INVOICE_STATUSES;
const READ_STATUSES: readonly string[] = [...OPEN_INVOICE_STATUSES, InvoiceStatus.DRAFT];
const POST_DELIVERY: readonly string[] = POST_DELIVERY_ORDER_STATUSES;

function statusIn(statuses: readonly string[]): Prisma.Sql {
  return Prisma.join(statuses.map((s) => Prisma.sql`${s}::"InvoiceStatus"`));
}

/** The one statement. Exported for the statement-count spec and the SQL review; callers use `readReceivables`. */
export function receivablesSql(
  tenantId: string,
  customerIds?: readonly string[],
  order: ReceivablesScope["order"] = "due",
): Prisma.Sql {
  return Prisma.sql`SELECT "i"."id" AS "id", "i"."invoiceNumber" AS "invoiceNumber", "i"."customerId" AS "customerId",
      "i"."status"::text AS "status", "o"."status"::text AS "orderStatus", "i"."orderId" AS "orderId",
      "i"."total"::text AS "total", (${confirmedPaidSql("i")})::text AS "confirmedPaid",
      "i"."dueDate" AS "dueDate", "i"."issueDate" AS "issueDate", "i"."sentAt" AS "sentAt",
      "i"."depositPercent"::text AS "depositPercent", "i"."depositDueDate" AS "depositDueDate",
      "i"."expectedPaymentMethod"::text AS "expectedPaymentMethod", "i"."updatedAt" AS "updatedAt"
    FROM "Invoice" "i"
    LEFT JOIN "Order" "o" ON "o"."id" = "i"."orderId" AND "o"."tenantId" = ${tenantId}
      AND "i"."status" = ${InvoiceStatus.DRAFT}::"InvoiceStatus"
    WHERE "i"."tenantId" = ${tenantId}
      AND "i"."status" IN (${statusIn(READ_STATUSES)})
      ${customerIds ? Prisma.sql`AND "i"."customerId" = ANY(${[...customerIds]}::text[])` : Prisma.empty}
      AND ${balanceDueSql("i")}
    ORDER BY ${
      order === "issuedNewestFirst"
        ? Prisma.sql`"i"."issueDate" DESC, "i"."invoiceNumber" ASC, "i"."id"`
        : Prisma.sql`"i"."customerId", "i"."dueDate" ASC NULLS FIRST, "i"."id"`
    }`;
}

/**
 * W-1475 S1: the moment a historical read is judged at. `at` must be a local midnight in the tenant's zone (the end of
 * the statement's day, the only instant a statement asks about), so each column class is cut exactly (SA-906):
 * - real instants (a payment's collection and reversal, `writtenOffAt`) against `at` itself, half-open;
 * - the calendar-date `issueDate` against the stamp of the day `at` begins: issued on or before the statement's day.
 *   Never against `at`: a UTC-midnight stamp read as an instant moves a day for a west-of-UTC tenant.
 */
export function receivablesAtCut(at: Date, zone: string | null): ReceivablesAtCut {
  const valid = at instanceof Date && !Number.isNaN(at.getTime());
  const nextDay = valid ? tenantTodayDay(zone, at) : "";
  if (!valid || startOfLocalDay(nextDay, zone).getTime() !== at.getTime())
    throw new InternalServerErrorException({
      code: API_ERROR_CODES.RECEIVABLES_AT_NOT_DAY_END,
      message: `receivables: \`at\` must be a local midnight in ${zone ?? "UTC"} (the end of a statement day), got ${valid ? at.toISOString() : String(at)}`,
    });
  return {
    at,
    day: tenantTodayDay(zone, new Date(at.getTime() - 1)),
    issuedBefore: new Date(`${nextDay}T00:00:00.000Z`),
  };
}

/**
 * W-1475 S1 (SA-B B1, spec §5): the historical body, what was owed at the end of the statement's day. Same columns and
 * order as `receivablesSql`, so the one mapper reads both. Issued on or before the day; a VOID invoice is out at every
 * date (A2); WRITTEN_OFF is open until `writtenOffAt`, out at every date when it has none (A3);
 * W-3625: whatever its status today, an invoice whose write-off events up to then net above zero is out (an undated event
 * counts at every date; `writtenOffAtEndOf` is the same rule for the statement's lines); a DRAFT only on a
 * post-delivery order or with no order and `sentAt` set (the `RECEIVABLE_DRAFT_WHERE` set; another draft never was a
 * receivable); paid at `at` is `confirmedPaidAtSql`; today's total (A4). Tenant-bound on the invoice and the order join, every value bound, no `NOW()`.
 */
export function receivablesAtSql(
  tenantId: string,
  at: Date,
  zone: string | null,
  customerIds?: readonly string[],
): Prisma.Sql {
  const cut = receivablesAtCut(at, zone);
  const t = Prisma.sql`${cut.at.toISOString()}::timestamp`;
  const paid = confirmedPaidAtSql("i", cut);
  return Prisma.sql`SELECT "i"."id" AS "id", "i"."invoiceNumber" AS "invoiceNumber", "i"."customerId" AS "customerId",
      "i"."status"::text AS "status", "o"."status"::text AS "orderStatus", "i"."orderId" AS "orderId",
      "i"."total"::text AS "total", (${paid})::text AS "confirmedPaid",
      "i"."dueDate" AS "dueDate", "i"."issueDate" AS "issueDate", "i"."sentAt" AS "sentAt",
      "i"."depositPercent"::text AS "depositPercent", "i"."depositDueDate" AS "depositDueDate",
      "i"."expectedPaymentMethod"::text AS "expectedPaymentMethod"
    FROM "Invoice" "i"
    LEFT JOIN "Order" "o" ON "o"."id" = "i"."orderId" AND "o"."tenantId" = ${tenantId}
      AND "i"."status" = ${InvoiceStatus.DRAFT}::"InvoiceStatus"
    WHERE "i"."tenantId" = ${tenantId}
      AND "i"."issueDate" < ${cut.issuedBefore.toISOString()}::timestamp
      AND ("i"."status" IN (${statusIn(OWED_STATUSES)})
        OR ("i"."status" = ${InvoiceStatus.PAID}::"InvoiceStatus" AND NOT (${settledByCutSql("i", cut)}))
        OR ("i"."status" = ${InvoiceStatus.WRITTEN_OFF}::"InvoiceStatus" AND "i"."writtenOffAt" >= ${t})
        OR ("i"."status" = ${InvoiceStatus.DRAFT}::"InvoiceStatus" AND ("o"."status"::text IN (${Prisma.join([...POST_DELIVERY])})
          OR ("i"."orderId" IS NULL AND "i"."sentAt" IS NOT NULL))))
      AND NOT COALESCE((SELECT SUM("w"."amount") FROM "InvoiceWriteOffEvent" "w" WHERE "w"."invoiceId" = "i"."id"
        AND "w"."tenantId" = ${tenantId} AND ("w"."at" IS NULL OR "w"."at" < ${t})), 0) > 0
      ${customerIds ? Prisma.sql`AND "i"."customerId" = ANY(${[...customerIds]}::text[])` : Prisma.empty}
      AND "i"."total" - ${paid} > 0.005
    ORDER BY "i"."customerId", "i"."dueDate" ASC NULLS FIRST, "i"."id"`;
}

const money = (v: string | null, field: string, id: string): number => {
  const n = Number(v);
  if (v == null || !Number.isFinite(n))
    throw new Error(`receivables: ${field} of ${id} is not a number`);
  return n;
};

/** Which body a row came from: `at` reads PAID and WRITTEN_OFF as owed then, and never an OTHER_DRAFT. */
export type ReceivablesBody = "today" | "at";

function kindOf(r: SqlRow, body: ReceivablesBody): ReceivableKind {
  const { status, orderStatus } = r;
  if (OWED_STATUSES.includes(status)) return "OWED";
  if (body === "at" && (status === InvoiceStatus.PAID || status === InvoiceStatus.WRITTEN_OFF))
    return "OWED";
  if (status === InvoiceStatus.DRAFT) {
    if (orderStatus && POST_DELIVERY.includes(orderStatus)) return "DELIVERED_NOT_INVOICED";
    if (r.orderId == null && r.sentAt != null) return "DELIVERED_NOT_INVOICED"; // W-1552: issued, then back to DRAFT
    if (body === "today") return "OTHER_DRAFT";
  }
  throw new Error(`receivables: status ${status} is not read`);
}

/** The ONE mapper from a SQL row to a reader row. Throws on any undefined field rather than ship a hole. */
export function toReceivableRow(
  r: SqlRow,
  todayDay: string,
  intervalDays: number,
  body: ReceivablesBody = "today",
): ReceivableRow {
  const kind = kindOf(r, body);
  const total = money(r.total, "total", r.id);
  const confirmedPaid = money(r.confirmedPaid, "confirmedPaid", r.id);
  const daysPastDue = daysLateOn(todayDay, r.dueDate);
  // the deposit amount is never stored: depositPercent x total, by the one rule (deposit-fields.ts, #1529)
  const deposit = computeDepositFields(
    { total, depositPercent: r.depositPercent, depositDueDate: r.depositDueDate },
    confirmedPaid,
    todayDay,
  );
  const row: ReceivableRow = {
    invoiceId: r.id,
    invoiceNumber: r.invoiceNumber,
    customerId: r.customerId,
    kind,
    status: r.status as InvoiceStatus,
    total,
    confirmedPaid,
    balance: confirmedBalance(total, [{ amount: confirmedPaid, status: CONFIRMED_STATUS }]),
    dueDate: r.dueDate ?? null,
    issueDate: r.issueDate,
    sentAt: r.sentAt ?? null,
    daysPastDue,
    bucket: kind === "OWED" ? agingBucketOf(r.dueDate ? daysPastDue : null, intervalDays) : null,
    depositAmount: deposit.depositAmount,
    depositDueDate: r.depositDueDate ?? null,
    depositOverdue: kind === "OWED" && deposit.depositOverdue, // SA-1164 D3f: an unsent DRAFT's deposit is never late
    expectedPaymentMethod: r.expectedPaymentMethod ?? null,
    updatedAt: r.updatedAt ?? null,
  };
  for (const [key, value] of Object.entries(row))
    if (value === undefined) throw new Error(`receivables: ${key} of ${r.id} is undefined`);
  return row;
}

export async function readReceivables(
  db: RawSqlDb,
  scope: ReceivablesScope,
): Promise<{ rows: ReceivableRow[]; summary: ReceivablesSummary }> {
  const { tenantId, now, zone } = scope;
  if (!tenantId) throw new Error("readReceivables needs a tenant id (never an unscoped read)");
  if (!(now instanceof Date) || Number.isNaN(now.getTime()))
    throw new Error("readReceivables needs a valid `now`");
  if (zone === undefined) throw new Error("readReceivables needs a zone (null means UTC)");
  if (scope.tenantContext === undefined)
    throw new Error("readReceivables needs a tenantContext (null only on a cron or system path)");
  const requestTenant = scope.tenantContext?.getOrNull() ?? null;
  if (requestTenant && requestTenant !== tenantId)
    throw new Error("readReceivables: the tenant id differs from the request's tenant");
  const intervalDays = scope.intervalDays ?? AGING_INTERVAL_DAYS;
  agingBucketOf(null, intervalDays); // refuses a bad interval before any read
  // a historical `at` is refused, coded, before any read: not a day end, not before `now`, or newest-first
  const cut = scope.at === undefined ? null : receivablesAtCut(scope.at, zone);
  if (cut && cut.at.getTime() >= now.getTime())
    throw new InternalServerErrorException({
      code: API_ERROR_CODES.RECEIVABLES_AT_NOT_PAST,
      message: "readReceivables: `at` must be before `now` (read today's figures without `at`)",
    });
  if (cut && scope.order === "issuedNewestFirst")
    throw new InternalServerErrorException({
      code: API_ERROR_CODES.RECEIVABLES_AT_ORDER_UNSUPPORTED,
      message:
        "readReceivables: a historical read is in due order only (issuedNewestFirst is today's)",
    });
  if (scope.customerIds && scope.customerIds.length === 0)
    return { rows: [], summary: summarizeReceivables([]) };

  const sqlRows = (await db.$queryRaw(
    cut
      ? receivablesAtSql(tenantId, cut.at, zone, scope.customerIds)
      : receivablesSql(tenantId, scope.customerIds, scope.order),
  )) as SqlRow[];
  if (sqlRows.length >= RECEIVABLES_ROWS_WARN)
    logger.warn(
      `receivables: ${sqlRows.length} owing rows for one tenant read (warn at ${RECEIVABLES_ROWS_WARN}); time for the SQL-aggregate body`,
    );
  // the statement's day in historical mode (the tenant day before `at`), else the tenant's today
  const todayDay = cut ? cut.day : tenantTodayDay(zone, now);
  const rows = sqlRows
    .map((r) => toReceivableRow(r, todayDay, intervalDays, cut ? "at" : "today"))
    .filter((r) => r.balance > 0);
  return { rows, summary: summarizeReceivables(rows) };
}
