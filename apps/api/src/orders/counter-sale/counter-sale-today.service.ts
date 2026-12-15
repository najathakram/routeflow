import { BadRequestException, ForbiddenException, Injectable } from "@nestjs/common";
import type { TodaysSalesResponse } from "@routeflow/types";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import {
  addCalendarDays,
  calendarDateFromIso,
  isoFromCalendarDate,
  parseCalendarDay,
  startOfCalendarDay,
  startOfLocalDay,
} from "../../common/calendar-date";
import { resolveTenantZone, resolveZone } from "../../common/tenant-time-zone";
import { configuredTaxRatePercent } from "../../common/tax-rate";
import { PrismaService } from "../../prisma/prisma.service";
import type { CounterSaleTodayDto } from "./counter-sale-today.dto";
import {
  TODAYS_SALES_DEFAULT_LIMIT,
  carriedReturnSelect,
  carriedReturnWhere,
  creditNoteFacts,
  creditNoteIdsToRead,
  creditNoteReadSelect,
  creditNoteReadWhere,
  counterSalesWhere,
  creditNotesInWindowWhere,
  foldSummary,
  handOverCandidateSelect,
  handOverCandidatesWhere,
  handOverPayments,
  liveCounterSalesWhere,
  pageCreditNoteIds,
  pageQuery,
  paidOnDaysSalesWhere,
  salePaymentSelect,
  salePaymentsWhere,
  toHandOverRows,
  toTodaysSaleRow,
  windowReturnsWhere,
  type ReturnProvenance,
  type TodayOrderRecord,
} from "./counter-sale-today";
import { groupWindowPayments } from "./window-payment-groups";
import { paidPayoutsInWindow, tillCashPayoutTotal } from "../../refunds/refund-reader";

/**
 * The zone the window is cut in: the tenant's, or UTC when it has none or an unknown one. Delegates to the one
 * resolver the "Today's sales" read uses (resolveZone -> resolveTenantZone), so the void window and the register's
 * day can never disagree.
 */
export function effectiveZone(tz: string | null): string {
  return resolveTenantZone(tz).zone;
}

const badDay = (message: string) =>
  new BadRequestException({ code: API_ERROR_CODES.COUNTER_SALES_DAY_INVALID, message });

/**
 * GET /orders/counter-sale/today (POS-7b): the register's "Today's sales" read. Read-only: no writes, no
 * locks, no key. Every read rides forTenant(); the day is the TENANT's calendar day, cut by the shared
 * calendar-date helpers (DST-safe), never by this class.
 *
 * Query budget (a spec pins it): the zone (1) + the page `findMany` (1) + the `count` (1), and on page 1 only the
 * six whole-day summary queries: `order.aggregate`, `invoicePayment.findMany` (the day's counter payments, classified in code
 * by the day close's own predicate),
 * `invoicePayment.aggregate` (paid on the day's own sales), `creditNote.findMany` (ids created in the window),
 * `invoicePayment.findMany` (the day's POS-mode hand-over candidates, v5-filtered in code; the same rows feed
 * the summary's hand-over line and `handOverRows`, so the rows add no query) and `return.findMany` (a day's few
 * returns). No per-row call. Plus ONE more read, after the page, when the page is not empty: the returns carried
 * on other orders (`carriedReturnWhere`: behind a page payment's credit note, or with an item sold on a page order), so an
 * INLINE return filed on another order is found (SA-838 e). And ONE more,
 * when the page or its returns name any credit note: the notes themselves with the PAID amount applied anywhere (SA-838a).
 * Rows and summary are two reads, not one transaction: a sale rung between them can show in one and not the other
 * until the next refetch (accepted; the web refetches both together).
 */
@Injectable()
export class CounterSaleTodayService {
  constructor(private readonly prisma: PrismaService) {}

  async today(query: CounterSaleTodayDto, now: Date = new Date()): Promise<TodaysSalesResponse> {
    const tenantId = this.prisma.getTenantId();
    // forTenant() is UNSCOPED without a tenant: refuse, like the by-key read.
    if (!tenantId) throw new ForbiddenException("Today's sales needs a tenant-scoped session");

    // SA-738r: the one resolver; the zone is resolved once per request and passed down.
    const { zone } = await resolveZone(this.prisma, { tenantId });
    const today = calendarDateFromIso(startOfCalendarDay(now, zone));
    const day = query.day ?? today;
    if (!parseCalendarDay(day)) throw badDay("day must be a real calendar day (YYYY-MM-DD)");
    // YYYY-MM-DD strings order the same as the days they name.
    if (day > today) throw badDay("day cannot be after today");

    const nextDay = calendarDateFromIso(addCalendarDays(new Date(isoFromCalendarDate(day)), 1));
    const window = { start: startOfLocalDay(day, zone), end: startOfLocalDay(nextDay, zone) };

    const page = query.page ?? 1;
    const limit = query.limit ?? TODAYS_SALES_DEFAULT_LIMIT;
    const db = this.prisma.forTenant();

    const [rows, total, whole, configuredTaxPercent] = await Promise.all([
      db.order.findMany(pageQuery(tenantId, window, page, limit)) as Promise<TodayOrderRecord[]>,
      db.order.count({ where: counterSalesWhere(tenantId, window) }),
      page === 1 ? this.summary(db, tenantId, window) : Promise.resolve(null),
      // one read per page: the rate a stored line rate must equal before a row names it
      configuredTaxRatePercent(this.prisma),
    ]);

    // B1262 / SA-838 (e) + SA-838a: ONE batched read of the returns filed elsewhere that belong to the page: those behind the
    // page's credit-note payments (an INLINE return carried on another order), and those with an item sold on a page order (its
    // own credit never applied here: kept, or spent on a third order). The emailed receipt builds the same where, so a row and its
    // emailed receipt find the same returns. Skipped on an empty page.
    const creditNoteIds = pageCreditNoteIds(rows);
    const orderIds = rows.map((r) => r.id);
    const carriedReturns: ReturnProvenance[] =
      creditNoteIds.length === 0 && orderIds.length === 0
        ? []
        : await db.return.findMany({
            where: carriedReturnWhere(tenantId, creditNoteIds, orderIds),
            select: carriedReturnSelect,
          });

    // SA-838a I2: ONE batched read of every credit note the page's payments and returns name (status, and the PAID amount
    // applied to it anywhere); skipped when there are none. A note this read does not return is never claimed as a credit.
    const noteIds = creditNoteIdsToRead(rows, carriedReturns);
    const creditNotes =
      noteIds.length === 0
        ? new Map()
        : creditNoteFacts(
            await db.creditNote.findMany({
              where: creditNoteReadWhere(tenantId, noteIds),
              select: creditNoteReadSelect,
            }),
          );

    return {
      data: rows.map((r) =>
        toTodaysSaleRow(r, configuredTaxPercent, carriedReturns, creditNotes, zone),
      ),
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        day,
        timezone: zone,
        windowStart: window.start.toISOString(),
        windowEnd: window.end.toISOString(),
      },
      summary: whole?.summary ?? null,
      // row 342: the hand-overs the summary already read, as rows; [] on later pages (no summary, no read)
      handOverRows: whole?.handOverRows ?? [],
    };
  }

  /**
   * The whole day, six queries (never per-row), folded in counter-sale-today.ts: the day's sales (aggregate), the
   * money that CAME IN in the window by method (groupBy on `paidAt`, sales of any day), what is paid on the day's own
   * sales (aggregate, for `onAccount`), the ids of the credit notes created in the window, and then the returns counted
   * in the window (a day's few returns are read whole so the per-return amount rule applies; a grouped sum cannot).
   * The credit-note ids come first because a store-credit return is dated by its credit note, which has no relation.
   */
  private async summary(
    db: ReturnType<PrismaService["forTenant"]>,
    tenantId: string,
    window: { start: Date; end: Date },
  ) {
    const [sales, payments, paidOnSales, creditNotes, handOverCandidates] = await Promise.all([
      db.order.aggregate({
        where: liveCounterSalesWhere(tenantId, window),
        _count: { _all: true },
        _sum: { total: true },
      }),
      // the rows, not a grouped sum: the till-money predicate needs each row's group id and check state (row 374 a)
      db.invoicePayment.findMany({
        where: salePaymentsWhere(tenantId, window),
        select: salePaymentSelect,
      }),
      db.invoicePayment.aggregate({
        where: paidOnDaysSalesWhere(tenantId, window),
        _sum: { amount: true },
      }),
      db.creditNote.findMany({
        where: creditNotesInWindowWhere(tenantId, window),
        select: { id: true },
      }),
      // SA-763r R7: candidates by the SQL predicates; the v5 group id is matched in code below.
      db.invoicePayment.findMany({
        where: handOverCandidatesWhere(tenantId, window),
        select: handOverCandidateSelect,
      }),
    ]);
    const returns = await db.return.findMany({
      where: windowReturnsWhere(
        tenantId,
        window,
        creditNotes.map((c) => c.id),
      ),
      select: {
        refundMethod: true,
        refundTender: true, // SA-740r2: the tender of a recorded refund (the ONLY source; null = not recorded)
        refundAmount: true,
        creditSubtotal: true,
        creditTax: true,
        creditCategoryTax: true,
      },
    });
    // ONE filter, two folds: the summary's hand-over line and the rows come from the same tenders (row 342).
    const handOvers = handOverPayments(handOverCandidates);
    // The counter sales' money in goes through the SAME classification the Z report folds with (a counter tender row, a credit
    // application, or not till money): an office CASH payment with its own group id on a counter invoice is not till cash here.
    const grouped = groupWindowPayments(
      payments.map((p) => ({
        ...p,
        invoice: { orderId: p.invoice?.orderId ?? null, order: { counterSale: true } },
      })),
    );
    const paymentGroups = [...grouped.byMethod].map(([method, amount]) => ({
      method,
      _sum: { amount },
    }));
    return {
      summary: foldSummary({
        sales,
        payments: paymentGroups,
        paidOnSales,
        returns,
        handOvers,
        cashPayouts: tillCashPayoutTotal(
          await paidPayoutsInWindow(db, tenantId, { from: window.start, to: window.end }),
        ),
      }),
      handOverRows: toHandOverRows(handOvers),
    };
  }
}
