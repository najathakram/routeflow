import { BadRequestException, UnprocessableEntityException } from "@nestjs/common";
import { InvoiceStatus, PaymentStatus, Prisma } from "@prisma/client";
import { isOpeningInvoice } from "../common/invoiced-sales";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { confirmedBalance } from "./invoice-balance-classify";
import { OPEN_INVOICE_STATUSES } from "./invoice-status-sets";
import { CONFIRMED_STATUS } from "./payment-predicates";

/**
 * SA-770 (ACTION-ITEMS row 294): "overdue" means a BALANCE IS DUE. The `Invoice` model stores no balance
 * (the TS readers derive it, `deriveInvoiceDetailFields`: `total - splitConfirmed(payments)` rounded to
 * cents), so a SQL reader that selects overdue rows needs the same rule in SQL. This is that rule, once:
 * every query that means "past its due day AND still owes" goes through `balanceDueSql` / the readers
 * below, and invoice-balance-sql.parity.db.spec.ts pins the SQL against the TS balance row for row.
 *
 * The rule: balance = `total - SUM(InvoicePayment.amount WHERE status = CONFIRMED_STATUS)`. Every method
 * counts (cash, credit-note and advance applications are all `InvoicePayment` rows, exactly as
 * `splitConfirmed` adds its three buckets); DRAFT, VOID and PENDING rows never do. "Owes" is `> 0.005`,
 * the SQL twin of `roundMoney(balance) > 0` on a cents-exact `numeric(10,2)` difference. The status rule
 * (`isSettled`: PAID / VOID / WRITTEN_OFF read as 0) is NOT part of the arithmetic; the readers apply it
 * through their open-status set.
 */

/** Above this many matching ids the overdue LIST is refused (422), never truncated. */
export const OVERDUE_IDS_CAP = 10_000;

/** The raw-SQL surface the readers need (a `PrismaService`, a transaction client or a test fake). */
export interface RawSqlDb {
  $queryRaw: (sql: Prisma.Sql) => Promise<unknown>;
  $executeRaw: (sql: Prisma.Sql) => Promise<number>;
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The SQL predicate "this invoice still owes": `<alias>."total" - COALESCE(SUM(confirmed payments), 0) > 0.005`.
 * `alias` must name the `"Invoice"` row in the surrounding query. The confirmed status is a bound value
 * built from the pricing constant, never a typed literal; the alias is checked as a plain identifier.
 */
export function balanceDueSql(alias: string): Prisma.Sql {
  if (!IDENTIFIER.test(alias))
    throw new Error(`balanceDueSql: "${alias}" is not a plain SQL alias`);
  const a = Prisma.raw(`"${alias}"`);
  return Prisma.sql`${a}."total" - ${confirmedPaidSql(alias)} > 0.005`;
}

/**
 * SA-1551: the SQL "Σ confirmed payments" of the `"Invoice"` row named `alias` (0 when it has none), the one expression
 * the "owes" filter above and the receivables reader's paid column share. Same rule as `sumConfirmed`: every method
 * counts, only `CONFIRMED_STATUS` rows. A per-invoice scalar: no statement sums across invoices.
 */
export function confirmedPaidSql(alias: string): Prisma.Sql {
  if (!IDENTIFIER.test(alias))
    throw new Error(`confirmedPaidSql: "${alias}" is not a plain SQL alias`);
  const a = Prisma.raw(`"${alias}"`);
  return Prisma.sql`COALESCE((SELECT SUM(p."amount") FROM "InvoicePayment" p WHERE p."invoiceId" = ${a}."id" AND p."status" = ${CONFIRMED_STATUS}::"PaymentStatus"), 0)`;
}

/** W-1475 S1: a historical read's cut (`receivablesAtCut`): `at` is a local midnight, `issuedBefore` the stamp of its day. */
export interface ReceivablesAtCut {
  at: Date;
  /** The statement's day, the tenant day before `at` ("YYYY-MM-DD"). */
  day: string;
  issuedBefore: Date;
}

/**
 * W-1475 S1 ruling (c), the SQL twin of `collectedDayOf`: the `"InvoicePayment"` row `alias` was collected
 * (`settledAt ?? paidAt`) on or before the cut's day. A value at exactly midnight UTC is a typed day's stamp, cut like
 * `issueDate` (before `issuedBefore`); any other value is an instant, cut at `at`. Both bound, never `NOW()`.
 */
export function collectedBeforeSql(alias: string, cut: ReceivablesAtCut): Prisma.Sql {
  if (!IDENTIFIER.test(alias))
    throw new Error(`collectedBeforeSql: "${alias}" is not a plain SQL alias`);
  return dayBeforeCutSql(Prisma.raw(`COALESCE("${alias}"."settledAt", "${alias}"."paidAt")`), cut);
}

function dayBeforeCutSql(c: Prisma.Sql, cut: ReceivablesAtCut): Prisma.Sql {
  return Prisma.sql`CASE WHEN ${c} = date_trunc('day', ${c}) THEN ${c} < ${cutoffSql(cut.issuedBefore)} ELSE ${c} < ${cutoffSql(cut.at)} END`;
}

/**
 * W-2099, the SQL twin of `settleDayOf`: the PAID `"Invoice"` row `alias` is settled on or before the cut's day. Its settle
 * day is the LATER of `Invoice.paidAt` and the collected day of its last CONFIRMED payment, each cut by the one day-or-time
 * rule above. No `paidAt` and no payment: nothing to wait for, settled at every date (A3). Never `paidAt` alone: an import's
 * payments can be collected after it, a restate leaves it stale.
 */
export function settledByCutSql(alias: string, cut: ReceivablesAtCut): Prisma.Sql {
  if (!IDENTIFIER.test(alias))
    throw new Error(`settledByCutSql: "${alias}" is not a plain SQL alias`);
  const a = Prisma.raw(`"${alias}"`);
  const q = Prisma.raw(`"${alias}_q"`);
  return Prisma.sql`(${a}."paidAt" IS NULL OR ${dayBeforeCutSql(Prisma.sql`${a}."paidAt"`, cut)}) AND NOT EXISTS (SELECT 1 FROM "InvoicePayment" ${q} WHERE ${q}."invoiceId" = ${a}."id" AND ${q}."status" = ${CONFIRMED_STATUS}::"PaymentStatus" AND NOT ${collectedBeforeSql(`${alias}_q`, cut)})`;
}

/**
 * W-1475 S1 (SA-B B1): the SQL "Σ amounts that counted toward the `"Invoice"` row named `alias` at the end of the cut's
 * day", the historical twin of `confirmedPaidSql` (same columns, plus time; every value bound, never `NOW()`). A payment
 * counts when it was collected on or before the day (`collectedBeforeSql`, ruling c) AND either it is confirmed now, or
 * it is VOID and was reversed at or after `at` (`voidedAt ?? bouncedAt`, ruling b: it counted until it was reversed). A
 * VOID payment with neither date never counted (today's behaviour); PENDING and DRAFT never count. The invoice's issue
 * day is the caller's filter (`receivablesAtSql`); B7 (a deposit dates on its invoice's issue day) follows from it. A
 * per-invoice scalar: no statement sums across invoices.
 */
export function confirmedPaidAtSql(alias: string, cut: ReceivablesAtCut): Prisma.Sql {
  if (!IDENTIFIER.test(alias))
    throw new Error(`confirmedPaidAtSql: "${alias}" is not a plain SQL alias`);
  for (const d of [cut.at, cut.issuedBefore])
    if (!(d instanceof Date) || Number.isNaN(d.getTime()))
      throw new Error("confirmedPaidAtSql needs a valid cut");
  const a = Prisma.raw(`"${alias}"`);
  const p = Prisma.raw(`"${alias}_p"`);
  return Prisma.sql`COALESCE((SELECT SUM(${p}."amount") FROM "InvoicePayment" ${p} WHERE ${p}."invoiceId" = ${a}."id" AND ${collectedBeforeSql(`${alias}_p`, cut)} AND (${p}."status" = ${CONFIRMED_STATUS}::"PaymentStatus" OR (${p}."status" = ${PaymentStatus.VOID}::"PaymentStatus" AND COALESCE(${p}."voidedAt", ${p}."bouncedAt") >= ${cutoffSql(cut.at)}))), 0)`;
}

export interface OverdueScope {
  /** The open statuses to select from (the caller's set: list, bookkeeping and the sweep differ). */
  statuses: readonly string[];
  /** Narrow to one customer (a buyer's own list, or the list's customer filter). */
  customerId?: string | null;
}

/** `i.status IN (<each bound and cast to the enum>)`. */
function statusIn(statuses: readonly string[]): Prisma.Sql {
  return Prisma.join(statuses.map((s) => Prisma.sql`${s}::"InvoiceStatus"`));
}

/** A cutoff rides as a bound ISO instant cast to `timestamp` (the column's UTC wall clock). */
function cutoffSql(cutoff: Date): Prisma.Sql {
  return Prisma.sql`${cutoff.toISOString()}::timestamp`;
}

function requireTenant(tenantId: string): void {
  if (!tenantId) throw new Error("overdue invoice reads need a tenant id (never an unscoped read)");
}

/** The shared WHERE body: tenant, open status, due day over, balance due (and optionally one customer). */
function overdueWhere(
  tenantId: string,
  cutoff: Date,
  statuses: readonly string[],
  customerId?: string | null,
): Prisma.Sql {
  return Prisma.sql`"i"."tenantId" = ${tenantId}
      AND "i"."status" IN (${statusIn(statuses)})
      AND "i"."dueDate" < ${cutoffSql(cutoff)}
      ${customerId ? Prisma.sql`AND "i"."customerId" = ${customerId}` : Prisma.empty}
      AND ${balanceDueSql("i")}`;
}

/**
 * The ids of the tenant's invoices in `statuses` whose due day has passed (`dueDate < cutoff`) and that
 * still owe. Tenant-scoped, every value bound. More than `OVERDUE_IDS_CAP` matches is a coded 422
 * `OVERDUE_FILTER_TOO_BROAD`: the list pages over `id IN ids`, so a silently truncated set would make
 * the counts and the pages lie.
 */
export async function overdueInvoiceIds(
  db: RawSqlDb,
  tenantId: string,
  cutoff: Date,
  scope: OverdueScope,
): Promise<string[]> {
  requireTenant(tenantId);
  if (scope.statuses.length === 0) return [];
  const rows = (await db.$queryRaw(
    Prisma.sql`SELECT "i"."id" AS "id" FROM "Invoice" "i"
      WHERE ${overdueWhere(tenantId, cutoff, scope.statuses, scope.customerId)}
      ORDER BY "i"."id"
      LIMIT ${OVERDUE_IDS_CAP + 1}`,
  )) as { id: string }[];
  if (rows.length > OVERDUE_IDS_CAP) {
    throw new UnprocessableEntityException({
      code: API_ERROR_CODES.OVERDUE_FILTER_TOO_BROAD,
      message: "Too many invoices are overdue to list at once. Filter by customer and try again.",
    });
  }
  return rows.map((r) => r.id);
}

/**
 * B1513: the ids of the tenant's invoices in `statuses` that are due from `from` through `to` (both literal stamps of
 * the tenant's calendar days) AND still owe a balance. The "Due soon" list pages over `id IN ids`, so an invoice whose
 * confirmed payments already cover its total (status not yet PAID) is not listed. Capped like `overdueInvoiceIds`.
 */
export async function dueWindowInvoiceIds(
  db: RawSqlDb,
  tenantId: string,
  from: Date,
  to: Date,
  scope: OverdueScope,
): Promise<string[]> {
  requireTenant(tenantId);
  if (scope.statuses.length === 0) return [];
  const rows = (await db.$queryRaw(
    Prisma.sql`SELECT "i"."id" AS "id" FROM "Invoice" "i"
      WHERE "i"."tenantId" = ${tenantId}
        AND "i"."status" IN (${statusIn(scope.statuses)})
        AND "i"."dueDate" >= ${cutoffSql(from)} AND "i"."dueDate" <= ${cutoffSql(to)}
        ${scope.customerId ? Prisma.sql`AND "i"."customerId" = ${scope.customerId}` : Prisma.empty}
        AND ${balanceDueSql("i")}
      ORDER BY "i"."id"
      LIMIT ${OVERDUE_IDS_CAP + 1}`,
  )) as { id: string }[];
  if (rows.length > OVERDUE_IDS_CAP) {
    throw new UnprocessableEntityException({
      code: API_ERROR_CODES.OVERDUE_FILTER_TOO_BROAD,
      message: "Too many invoices are due to list at once. Filter by customer and try again.",
    });
  }
  return rows.map((r) => r.id);
}

/** How many invoices `overdueInvoiceIds` would select — uncapped (a dashboard number must not 422). */
export async function overdueInvoiceCount(
  db: RawSqlDb,
  tenantId: string,
  cutoff: Date,
  scope: OverdueScope,
): Promise<number> {
  requireTenant(tenantId);
  if (scope.statuses.length === 0) return 0;
  const rows = (await db.$queryRaw(
    Prisma.sql`SELECT COUNT(*)::int AS "count" FROM "Invoice" "i"
      WHERE ${overdueWhere(tenantId, cutoff, scope.statuses, scope.customerId)}`,
  )) as { count: number | bigint }[];
  return Number(rows[0]?.count ?? 0);
}

/**
 * The overdue sweep's write: flip the tenant's `statuses` invoices to OVERDUE once their due day has
 * ended AND they still owe. Returns the number of rows flipped. `updatedAt` is stamped here because a raw
 * UPDATE bypasses Prisma's `@updatedAt`.
 *
 * LOCK-FIRST (CM2a). `db` MUST be a transaction client (the caller wraps this in a transaction): the row
 * locks live only as long as that transaction. Step 1 `SELECT id ... ORDER BY id FOR UPDATE` locks the
 * candidate invoices (the same predicate as the readers; id order is the house lock order, so it cannot
 * deadlock with `lockInvoicesForPayment`). Step 2 is a SEPARATE statement, so it takes a fresh snapshot
 * AFTER every lock is held: `UPDATE ... WHERE id = ANY(ids) AND <balanceDueSql>` reads the balance of an
 * invoice whose payment path has already committed. A single UPDATE would not: under READ COMMITTED, when
 * it waits on a row lock Postgres re-checks the WHERE on the new Invoice row only, and the correlated
 * InvoicePayment subquery keeps the old snapshot, so a just-paid invoice (held at SENT by P-3) could be
 * flipped on a stale balance. The overdue predicate itself is unchanged (SA-770: a balance is owed).
 */
export async function markInvoicesOverdue(
  db: RawSqlDb,
  tenantId: string,
  cutoff: Date,
  statuses: readonly string[],
): Promise<number> {
  requireTenant(tenantId);
  if (statuses.length === 0) return 0;
  const locked = (await db.$queryRaw(
    Prisma.sql`SELECT "i"."id" FROM "Invoice" "i"
      WHERE ${overdueWhere(tenantId, cutoff, statuses)}
      ORDER BY "i"."id"
      FOR UPDATE OF "i"`,
  )) as { id: string }[];
  if (!Array.isArray(locked) || locked.length === 0) return 0;
  return db.$executeRaw(
    Prisma.sql`UPDATE "Invoice" AS "i"
      SET "status" = ${InvoiceStatus.OVERDUE}::"InvoiceStatus", "updatedAt" = NOW()
      WHERE "i"."id" = ANY(${locked.map((r) => r.id)}::text[])
        AND "i"."tenantId" = ${tenantId}
        AND "i"."status" IN (${statusIn(statuses)})
        AND ${balanceDueSql("i")}`,
  );
}

/**
 * Row 318a: a reminder demands money on an ISSUED, UNPAID invoice. Only SENT, VIEWED, PARTIAL and OVERDUE
 * (`OPEN_INVOICE_STATUSES`, the web `canSendReminder` set) qualify; a DRAFT (never issued), PAID, VOID or
 * WRITTEN_OFF invoice is refused with the coded 400 REMINDER_NOT_ISSUED.
 */
export function assertReminderIssued(status: string): void {
  if ((OPEN_INVOICE_STATUSES as readonly string[]).includes(status)) return;
  throw new BadRequestException({
    code: API_ERROR_CODES.REMINDER_NOT_ISSUED,
    message: "A reminder can only be sent for an invoice that has been issued and is still unpaid.",
  });
}

/**
 * IF-3c: a reminder skips an opening-balance invoice by default (it is carried-over history the customer may not expect an
 * email about). The tenant key `import.openingItemsReminders` is LATER; until it lands the default is a hard skip.
 * Statements still list the row (it is owed money); only the reminder is refused.
 */
export function assertReminderNotOpening(inv: { legacyDocumentId?: string | null }): void {
  if (!isOpeningInvoice(inv)) return;
  throw new BadRequestException({
    code: API_ERROR_CODES.REMINDER_OPENING_INVOICE,
    message:
      "This invoice is an opening balance carried over from before RouteFlow, so no reminder is sent for it. It still appears on the customer's statement.",
  });
}

/**
 * A payment reminder demands a balance: refuse (coded 400, before any PDF or email work) when the
 * confirmed payments already cover the total. `sendReminder` only refused VOID and PAID, so an
 * exactly-paid or overpaid invoice still SENT (P-3) emailed a "$0.00 balance due" reminder. Same
 * arithmetic as `deriveInvoiceDetailFields`: `roundMoney(total - sumConfirmed(payments)) > 0`.
 */
export function assertReminderOwes(
  total: unknown,
  payments: ReadonlyArray<{ amount: unknown; status?: string }> | null | undefined,
): void {
  if (confirmedBalance(total, payments) > 0) return;
  throw new BadRequestException({
    code: API_ERROR_CODES.REMINDER_NO_BALANCE_DUE,
    message: "This invoice has no balance due, so there is nothing to remind about.",
  });
}
