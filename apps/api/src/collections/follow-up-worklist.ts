import { Prisma } from "@prisma/client";
import { AGING_INTERVAL_DAYS, roundMoney } from "@routeflow/pricing";
import { daysLateOn, tenantTodayDay } from "../common/calendar-date";
import { balanceDueSql, confirmedPaidSql, type RawSqlDb } from "../invoices/invoice-balance-sql";
import { OPEN_INVOICE_STATUSES } from "../invoices/invoice-status-sets";
import type { PolicyService } from "../policy/policy.service";
import { FOLLOW_UP_DAILY_BATCH_VALUES } from "../policy/policy-registry";

/**
 * W-1490 PR-A1: the Follow up worklist reader. One paged SQL read of the tenant's OVERDUE invoices that still owe, in the
 * order staff chase them:
 *   1. how late: over 90 days, then 61-90, then 31-60, then 1-30;
 *   2. the higher open balance first;
 *   3. the older due date first;
 *   4. the id (a stable page order).
 * Read only. It never writes an invoice or a payment; money answers open the existing payment flows (the structural
 * pin in PR-B keeps `collections/` that way). The open amount is the confirmed balance (`balanceDueSql`) and the
 * overdue days come from the server on the tenant's calendar day (`daysLateOn`), never from the client.
 */

/** The longest page a caller may ask for (the largest daily batch). */
export const MAX_FOLLOW_UP_PAGE = 50;

export interface FollowUpRow {
  invoiceId: string;
  invoiceNumber: string | null;
  customerId: string;
  customerName: string;
  /** The stored due day, YYYY-MM-DD. */
  dueDate: string;
  /** Total minus confirmed payments, rounded to cents (pending checks are not subtracted). */
  balanceDue: number;
  /** Whole tenant calendar days past the due day (always >= 1 here). */
  daysOverdue: number;
}

export interface FollowUpPage {
  rows: FollowUpRow[];
  /** The tenant's daily batch (policy `invoicing.followUpDailyBatch`): the default page size. */
  batch: number;
  /** True when more rows follow this page (one extra row is read to know). */
  hasMore: boolean;
}

/** The tenant's daily batch: the policy value when it is one of the offered sizes, else today's 10. */
async function dailyBatch(
  policies: Pick<PolicyService, "resolve">,
  tenantId: string,
): Promise<number> {
  const raw: unknown = await policies.resolve(tenantId, "invoicing.followUpDailyBatch");
  return (FOLLOW_UP_DAILY_BATCH_VALUES as readonly unknown[]).includes(raw) ? (raw as number) : 10;
}

export async function followUpWorklist(
  deps: { db: RawSqlDb; policies: Pick<PolicyService, "resolve"> },
  tenantId: string,
  opts: { timeZone?: string | null; limit?: number; offset?: number; now?: Date } = {},
): Promise<FollowUpPage> {
  if (!tenantId)
    throw new Error("the follow-up worklist needs a tenant id (never an unscoped read)");
  const batch = await dailyBatch(deps.policies, tenantId);
  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? batch)), MAX_FOLLOW_UP_PAGE);
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const today = tenantTodayDay(opts.timeZone, opts.now);
  const statuses = Prisma.join(OPEN_INVOICE_STATUSES.map((s) => Prisma.sql`${s}::"InvoiceStatus"`));

  const found = (await deps.db.$queryRaw(
    Prisma.sql`SELECT * FROM (
        SELECT "i"."id" AS "id", "i"."invoiceNumber" AS "invoiceNumber", "i"."customerId" AS "customerId",
               "c"."businessName" AS "customerName", "i"."dueDate" AS "dueDate",
               "i"."total" - ${confirmedPaidSql("i")} AS "balance",
               (${today}::date - "i"."dueDate"::date) AS "days"
          FROM "Invoice" "i"
          JOIN "Customer" "c" ON "c"."id" = "i"."customerId"
         WHERE "i"."tenantId" = ${tenantId}
           AND "i"."status" IN (${statuses})
           AND "i"."dueDate" < ${today}::date
           AND ${balanceDueSql("i")}
      ) "w"
      ORDER BY CASE WHEN "w"."days" > ${AGING_INTERVAL_DAYS * 3} THEN 4 WHEN "w"."days" > ${AGING_INTERVAL_DAYS * 2} THEN 3 WHEN "w"."days" > ${AGING_INTERVAL_DAYS} THEN 2 ELSE 1 END DESC,
               "w"."balance" DESC, "w"."dueDate" ASC, "w"."id" ASC
      LIMIT ${limit + 1} OFFSET ${offset}`,
  )) as Array<{
    id: string;
    invoiceNumber: string | null;
    customerId: string;
    customerName: string;
    dueDate: Date;
    balance: unknown;
  }>;

  const rows = found.slice(0, limit).map((r) => ({
    invoiceId: r.id,
    invoiceNumber: r.invoiceNumber,
    customerId: r.customerId,
    customerName: r.customerName,
    dueDate: r.dueDate.toISOString().slice(0, 10),
    balanceDue: roundMoney(Number(r.balance)),
    daysOverdue: daysLateOn(today, r.dueDate),
  }));
  return { rows, batch, hasMore: found.length > limit };
}
