import { Logger } from "@nestjs/common";
import { InvoiceStatus, Prisma } from "@prisma/client";
import {
  AGING_INTERVAL_DAYS,
  agingBucketOf,
  summarizeReceivables,
  type AgingBucket,
  type ReceivableKind,
  type ReceivablesSummary,
} from "@routeflow/pricing";
import { daysLateOn, tenantTodayDay } from "../common/calendar-date";
import { POST_DELIVERY_ORDER_STATUSES } from "../common/terminal-order-statuses";
import { computeDepositFields } from "../invoices/deposit-fields";
import { confirmedBalance } from "../invoices/invoice-balance-classify";
import { balanceDueSql, confirmedPaidSql, type RawSqlDb } from "../invoices/invoice-balance-sql";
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
 *   order is DELIVERED_NOT_INVOICED (the SA-1164 `RECEIVABLE_DRAFT_WHERE` set); every other DRAFT is OTHER_DRAFT.
 * - PENDING and DRAFT payments never lower a balance. Unapplied credit is never subtracted (SA-1197): it is its own
 *   read (`customers/available-credit.ts`), shown beside. `invoices/credit-exposure.ts` keeps its own basis (owner 11-30).
 * - `db` may be a transaction client, so a caller can read this and the credit in one snapshot.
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
}

interface SqlRow {
  id: string;
  invoiceNumber: string;
  customerId: string;
  status: string;
  orderStatus: string | null;
  total: string;
  confirmedPaid: string;
  dueDate: Date | null;
  issueDate: Date;
  sentAt: Date | null;
  depositPercent: string | null;
  depositDueDate: Date | null;
  expectedPaymentMethod: string | null;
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
      "i"."status"::text AS "status", "o"."status"::text AS "orderStatus",
      "i"."total"::text AS "total", (${confirmedPaidSql("i")})::text AS "confirmedPaid",
      "i"."dueDate" AS "dueDate", "i"."issueDate" AS "issueDate", "i"."sentAt" AS "sentAt",
      "i"."depositPercent"::text AS "depositPercent", "i"."depositDueDate" AS "depositDueDate",
      "i"."expectedPaymentMethod"::text AS "expectedPaymentMethod"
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

const money = (v: string | null, field: string, id: string): number => {
  const n = Number(v);
  if (v == null || !Number.isFinite(n))
    throw new Error(`receivables: ${field} of ${id} is not a number`);
  return n;
};

function kindOf(status: string, orderStatus: string | null): ReceivableKind {
  if (OWED_STATUSES.includes(status)) return "OWED";
  if (status === InvoiceStatus.DRAFT)
    return orderStatus && POST_DELIVERY.includes(orderStatus)
      ? "DELIVERED_NOT_INVOICED"
      : "OTHER_DRAFT";
  throw new Error(`receivables: status ${status} is not read`);
}

/** The ONE mapper from a SQL row to a reader row. Throws on any undefined field rather than ship a hole. */
export function toReceivableRow(r: SqlRow, todayDay: string, intervalDays: number): ReceivableRow {
  const kind = kindOf(r.status, r.orderStatus);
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
  if (scope.customerIds && scope.customerIds.length === 0)
    return { rows: [], summary: summarizeReceivables([]) };

  const sqlRows = (await db.$queryRaw(
    receivablesSql(tenantId, scope.customerIds, scope.order),
  )) as SqlRow[];
  if (sqlRows.length >= RECEIVABLES_ROWS_WARN)
    logger.warn(
      `receivables: ${sqlRows.length} owing rows for one tenant read (warn at ${RECEIVABLES_ROWS_WARN}); time for the SQL-aggregate body`,
    );
  const todayDay = tenantTodayDay(zone, now);
  const rows = sqlRows
    .map((r) => toReceivableRow(r, todayDay, intervalDays))
    .filter((r) => r.balance > 0);
  return { rows, summary: summarizeReceivables(rows) };
}
