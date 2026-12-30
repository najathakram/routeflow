import type { ListInvoicesDto } from "./dto/list-invoices.dto";
import { calendarDayOf } from "./settled-date-filter";
import { addCalendarDays, overdueCutoff, tenantTodayDay } from "../common/calendar-date";
import { type RawSqlDb, dueWindowInvoiceIds, overdueInvoiceIds } from "./invoice-balance-sql";
import { OPEN_INVOICE_STATUSES } from "./invoice-status-sets";
import { TO_COLLECT_WHERE } from "./to-collect";

/**
 * The invoice LIST query, lifted verbatim out of `InvoicesService.findAll` (size-ratchet prefactor for
 * F-05, #2093): pure filter / sort building, no Prisma call. The buyer scoping between the two filter
 * stages stays in the service (it needs the customer lookup) and still runs in the original order.
 */

/** Status / overdue / shipments filters: the first stage, before the buyer scoping. */
export function applyInvoiceStatusFilters(
  where: any,
  query: ListInvoicesDto,
  timeZone?: string | null,
  role?: string,
): void {
  const { status, statuses, isOverdue, shipped, toCollect } = query;
  // SA-1026: the To collect list, ANDed so it intersects any status filter. Staff only: a buyer's flag is ignored.
  if (toCollect && role !== "CUSTOMER") where.AND = [...(where.AND ?? []), TO_COLLECT_WHERE];
  // Shipments view: only invoices that carry a carrier tracking number.
  if (shipped) where.shippingTrackingNumber = { not: null };
  if (isOverdue) {
    // Derived overdue: unpaid invoices past the END of their due day in the tenant's zone
    // (SA-488: the same rule as the cron, recomputeStatus and bookkeeping aging).
    where.status = {
      in: [...OPEN_INVOICE_STATUSES], // the one open set (invoice-status-sets.ts)
    };
    where.dueDate = { lt: overdueCutoff(new Date(), timeZone) };
  } else if (statuses && statuses.length > 0) {
    // RF-204: normalize legacy "VOIDED" alias → the DB enum value "VOID"
    where.status = { in: statuses.map((s: string) => (s === "VOIDED" ? "VOID" : s)) };
  } else if (status) {
    // RF-204: normalize "VOIDED" → "VOID" for single-status filter
    where.status = (status as string) === "VOIDED" ? "VOID" : status;
  }
}

/**
 * P-30 / SA-1264 "Due soon": open invoices due from the TENANT's today through today + `dueWithinDays` (0 = due
 * today), on the tenant's calendar (`tenantTodayDay`), the same day `isOverdue` ends on. `dueDate` is a UTC-midnight
 * calendar stamp, so the bounds are literal day stamps. Merges into any `dueDate` clause already set and keeps an
 * explicit status filter; with none it reads the open set. Runs after the status filters.
 */
export function applyDueWithinDays(
  where: any,
  query: ListInvoicesDto,
  timeZone?: string | null,
  now: Date = new Date(),
): void {
  const days = query.dueWithinDays;
  if (days === undefined || days === null) return;
  const today = new Date(`${tenantTodayDay(timeZone, now)}T00:00:00.000Z`);
  const last = addCalendarDays(today, days).toISOString().slice(0, 10);
  where.dueDate = { ...(where.dueDate ?? {}), gte: today, lte: new Date(`${last}T23:59:59.999Z`) };
  if (!where.status) where.status = { in: [...OPEN_INVOICE_STATUSES] };
}

/**
 * SA-770 (row 294): the `isOverdue` status + due-day clauses above select by STATUS and DATE only, so an
 * overpaid or exactly-paid invoice that is not (yet) PAID would list as overdue. This second stage, run
 * AFTER the buyer scoping, narrows the list to invoices that still owe a balance: the ids come from the
 * one SQL balance predicate (`overdueInvoiceIds`, tenant-scoped, bound, capped with a coded 422) and the
 * list pages over `id IN ids`, so the counts and pages stay right. A no-op unless `isOverdue`. Returns
 * false when there is no tenant to scope to (the caller answers an empty page).
 */
export async function applyOverdueBalanceFilter(
  where: any,
  query: ListInvoicesDto,
  db: RawSqlDb,
  tenantId: string | null,
): Promise<boolean> {
  if (!query.isOverdue) return true;
  if (!tenantId) return false;
  const ids = await overdueInvoiceIds(db, tenantId, where.dueDate.lt, {
    statuses: where.status.in,
    customerId: where.customerId,
  });
  where.id = { in: ids };
  return true;
}

/**
 * B1513: "Due soon" lists invoices that still owe. The status + due-day clauses of `applyDueWithinDays` select by status
 * and date only, so an invoice already covered by confirmed payments (status not yet PAID) would list. This stage narrows
 * the list to ids that owe (the one SQL balance predicate), intersected with any id set the overdue stage set. A no-op
 * unless `dueWithinDays`. Returns false when there is no tenant to scope to (the caller answers an empty page).
 */
export async function applyDueSoonBalanceFilter(
  where: any,
  query: ListInvoicesDto,
  db: RawSqlDb,
  tenantId: string | null,
): Promise<boolean> {
  if (query.dueWithinDays === undefined || query.dueWithinDays === null) return true;
  if (!tenantId) return false;
  const ids = await dueWindowInvoiceIds(db, tenantId, where.dueDate.gte, where.dueDate.lte, {
    statuses: where.status.in ?? [...OPEN_INVOICE_STATUSES],
    customerId: where.customerId,
  });
  const had: string[] | undefined = where.id?.in;
  where.id = { in: had ? ids.filter((id) => had.includes(id)) : ids };
  return true;
}

const MAX_PRODUCT_WORDS = 8;

/**
 * The words a product search looks for on one line; none for a search with no letter (an invoice number).
 * A word runs from its first letter or digit to its last: "(pod)," is "pod", "3.5" and "x-2" stay whole.
 */
export const productSearchWords = (search = ""): string[] =>
  /\p{L}/u.test(search)
    ? (search.match(/[\p{L}\p{N}](?:\S*[\p{L}\p{N}])?/gu) ?? []).slice(0, MAX_PRODUCT_WORDS)
    : [];

/**
 * Search / issue-date / due-date filters: the second stage, after the buyer scoping.
 * @param productsOf W-3532: the tenant whose lines the search reads too: ONE line holds every word. `forTenant()` doesn't
 * scope a relation filter, so the line names its tenant. A search with no letter (an invoice number) reads no lines.
 */
export function applyInvoiceSearchAndDateFilters(
  where: any,
  query: ListInvoicesDto,
  productsOf?: string | null,
): void {
  const { search, dateFrom, dateTo, dueFrom, dueTo } = query;
  if (search) {
    const has = (contains: string) => ({ contains, mode: "insensitive" });
    where.OR = [
      { customer: { businessName: has(search) } },
      { invoiceNumber: has(search) },
      { shippingTrackingNumber: has(search) },
    ];
    const words = productsOf ? productSearchWords(search) : [];
    if (productsOf && words.length) {
      // The parent's name too: an older line of a flavor holds only "Mint", and the page shows "Acme Pod - Mint".
      const AND = words.map((w) => ({
        OR: [
          { description: has(w) },
          { product: { name: has(w) } },
          { product: { parent: { tenantId: productsOf, name: has(w) } } },
        ],
      }));
      where.OR.push({ items: { some: { tenantId: productsOf, AND } } });
    }
  }
  if (dateFrom || dateTo) {
    where.issueDate = {};
    if (dateFrom)
      where.issueDate.gte = new Date(`${calendarDayOf(dateFrom, "dateFrom")}T00:00:00.000Z`);
    // B89/L-047: issueDate is a UTC-midnight calendar stamp, so its day-end
    // bound is the LITERAL UTC instant of the date string — never a
    // host-local `setHours` mutation, which silently disagrees with the
    // UTC-midnight convention off a UTC host.
    if (dateTo) where.issueDate.lte = new Date(`${calendarDayOf(dateTo, "dateTo")}T23:59:59.999Z`);
  }
  // Due-soon window (Due today / Due tomorrow / Next 7 days chips). MERGE into any
  // dueDate clause `isOverdue` already set — the two intersect, they don't override
  // each other. `dueTo` widens to end-of-day like `dateTo`, otherwise a date-only
  // value truncates to midnight and drops invoices due later that same day.
  if (dueFrom || dueTo) {
    where.dueDate = { ...(where.dueDate ?? {}) };
    if (dueFrom) where.dueDate.gte = new Date(`${calendarDayOf(dueFrom, "dueFrom")}T00:00:00.000Z`);
    // B89/L-047: dueDate is also a UTC-midnight calendar stamp — same literal
    // UTC instant convention as issueDate above.
    if (dueTo) where.dueDate.lte = new Date(`${calendarDayOf(dueTo, "dueTo")}T23:59:59.999Z`);
  }
}

/** The list's `orderBy` from the `sortBy` / `sortOrder` params. */
export function invoiceListOrderBy(sortBy?: string, sortOrder?: string): any {
  const validSortFields: Record<string, string> = {
    date: "issueDate",
    issueDate: "issueDate",
    dueDate: "dueDate",
    total: "total",
    amount: "total",
    createdAt: "createdAt",
    status: "status",
    invoiceNumber: "invoiceNumber",
  };
  // m9: Object.hasOwn (not a bare index) so prototype keys — `constructor`,
  // `__proto__`, `toString`, `valueOf`… — can't resolve to an INHERITED value
  // and reach Prisma as a malformed orderBy (→ 500). Unknown OR inherited
  // falls back to the issueDate default.
  const orderField =
    sortBy && Object.hasOwn(validSortFields, sortBy) ? validSortFields[sortBy] : "issueDate";
  const orderDir = sortOrder === "asc" ? "asc" : "desc";
  // B169: `id` tiebreaker — issueDate/createdAt ties are STRUCTURAL (bulk
  // imports, UTC-midnight stamps sharing a value), so a single-key orderBy
  // leaves page order unstable across identical requests.
  // W-2143: issueDate is a start-of-day stamp, so same-day invoices tie; the one made last comes first. Invoice numbers
  // are text and mix styles (INV-2026-#### and INV-0073, 9999 and 10000), so they never break a tie.
  const keys: Record<string, string>[] = [{ [orderField]: orderDir }];
  if (orderField !== "createdAt" && orderField !== "invoiceNumber")
    keys.push({ createdAt: orderDir });
  return [...keys, { id: orderDir }];
}
