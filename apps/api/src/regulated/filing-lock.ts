import {
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
  Logger,
} from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import {
  anyLockedFiling,
  isLockedFiling,
  lockedFilingsCovering,
  lockFilingRowsCovering,
  type BucketRef,
  type FilingsDb,
} from "./filed-periods";
import { editReplacesLines } from "../orders/order-edit-payload";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { periodBucketOf } from "./period";

/**
 * B297 PR5 (SA-088 D4, SA-734r2 B6): what a LOCKED `RegulatedFiling` means for writes.
 *
 * A LOCKED filing closes the (tenant, category, period) triple. Two guards, defence in depth:
 *  (a) EDIT GUARD (user-facing, `assertSalesNotLockedForEdit`): before a money-bearing change to a regulated
 *      line whose SALE rows are booked into a locked period, refuse with 409 FILED_PERIOD_LOCKED naming the
 *      filing and the period;
 *  (b) LEDGER GUARD (the last line, `assertLedgerRowsNotLocked`): the ledger writers refuse any row whose
 *      `periodBucket` is covered by a LOCKED filing for the row's category (409 LEDGER_PERIOD_LOCKED, no rows).
 *      A sale row books into its invoice's issueDate bucket (`writeSaleEntries`), and an issueDate can be in the
 *      past: a manual past `issueDate` on an invoice, or an invoice made from a backdated order. When that date
 *      is in a locked month this guard refuses it on EVERY retry (a permanent cause, not only a race across a
 *      bucket boundary), so the user-facing copy asks for a date in the current period. W-965: the order bill (an
 *      INHERITED date) and the estimate convert (W-2840) no longer reach this refusal: `writeSaleEntries` with `lockedPeriod: "BOOK_CURRENT"` routes
 *      its rows first (`routeSaleRowsForLockedPeriods`). A date chosen at the request ("REFUSE") still does.
 * Returns and credit notes against a locked-period sale are NOT blocked at the edit guard: a return is a new
 * event booked today, and the locked period's SUM is untouched.
 */
type LockDb = FilingsDb & {
  regulatedSalesLedger?: { findMany(args: unknown): Promise<any[]> };
};

/** (b) the ledger guard: throws LEDGER_PERIOD_LOCKED when any row would book into a locked period. */
export async function assertLedgerRowsNotLocked(
  db: LockDb,
  rows: Array<BucketRef & { tenantId: string }>,
): Promise<void> {
  if (rows.length === 0) return;
  // The tenant comes from the rows: every row must carry the same non-empty tenantId, else fail closed.
  const tenantIds = new Set(rows.map((r) => r.tenantId ?? ""));
  const [tenantId] = [...tenantIds];
  if (tenantIds.size !== 1 || !tenantId) {
    new Logger("FilingLock").error("Ledger rows must all carry one tenantId");
    throw new InternalServerErrorException();
  }
  const unique = [
    ...new Map(rows.map((r) => [`${r.trackedCategoryId}|${r.periodBucket}`, r])).values(),
  ];
  // SA-995 §2: a ROW lock (FOR SHARE) on the covering filing rows, on the writer's own transaction `db`, then LOCKED
  // filtered here: a lock cannot slip in between this check and the writer's insert.
  const hit = (await lockFilingRowsCovering(db, unique, tenantId)).find((h) =>
    isLockedFiling(h.filing),
  );
  if (!hit) return;
  throw new ConflictException({
    code: API_ERROR_CODES.LEDGER_PERIOD_LOCKED,
    message: `The ${hit.filing.periodKey} filing for this category is locked: the regulated ledger cannot take a row for ${hit.periodBucket}.`,
    filingId: hit.filing.id,
    periodKey: hit.filing.periodKey,
  });
}

/** A late sale routed forward: one (category, original month) group of rows moved to the current month. */
export type RoutedPeriod = {
  trackedCategoryId: string;
  originalPeriod: string;
  bookedPeriod: string;
  rows: number;
};

/**
 * W-965 / SA-1137 (A5): the ONE routing step, pure. A SALE row whose date was inherited (an invoice made from a
 * backdated order) and whose (category, month) is covered by a LOCKED filing books into the CURRENT month instead:
 * `soldAt = now`, `periodBucket` = now's, `originalSoldAt` = the row's own date. The decision is per row, so on a
 * mixed invoice only the locked category's rows move, and it reads `isLockedFiling` (LOCKED only, never a status
 * literal): a GENERATED month books as before and `lockFiling`'s FILING_STALE rebuild catches it (SA-1137 A4).
 * `covering` is what `lockFilingRowsCovering` read under FOR SHARE on the writer's own transaction.
 */
export function routeSaleRowsForLockedPeriods<
  R extends { trackedCategoryId: string; periodBucket: string; soldAt: Date },
>(
  rows: R[],
  covering: Array<{ filing: { status: string }; trackedCategoryId: string; periodBucket: string }>,
  now: Date,
): { rows: Array<R & { originalSoldAt?: Date }>; routed: RoutedPeriod[] } {
  const locked = new Set(
    covering
      .filter((c) => isLockedFiling(c.filing))
      .map((c) => `${c.trackedCategoryId}|${c.periodBucket}`),
  );
  const bookedPeriod = periodBucketOf(now);
  const groups = new Map<string, RoutedPeriod>();
  const out = rows.map((r) => {
    if (!locked.has(`${r.trackedCategoryId}|${r.periodBucket}`)) return r;
    const key = `${r.trackedCategoryId}|${r.periodBucket}`;
    const g = groups.get(key) ?? {
      trackedCategoryId: r.trackedCategoryId,
      originalPeriod: r.periodBucket,
      bookedPeriod,
      rows: 0,
    };
    g.rows += 1;
    groups.set(key, g);
    return { ...r, soldAt: now, periodBucket: bookedPeriod, originalSoldAt: r.soldAt };
  });
  return { rows: out, routed: [...groups.values()] };
}

/**
 * The writer's side of `routeSaleRowsForLockedPeriods`: read the covering filings under FOR SHARE on the writer's
 * own transaction `db` (so a lock cannot land between this decision and the insert), then route. It always takes
 * the read (no `anyLockedFiling` exit first): the read is the share lock the lock's claim waits on, and a plain
 * read before it could miss a lock committing in between and refuse the bill (SA-1137 case 6).
 */
export async function routeSaleRowsIfLocked<
  R extends { trackedCategoryId: string; periodBucket: string; soldAt: Date },
>(db: LockDb, tenantId: string, rows: R[], now: Date) {
  const unique = [
    ...new Map(rows.map((r) => [`${r.trackedCategoryId}|${r.periodBucket}`, r])).values(),
  ];
  return routeSaleRowsForLockedPeriods(
    rows,
    await lockFilingRowsCovering(db, unique, tenantId),
    now,
  );
}

/** One `regulated.sale_booked_late` audit row per routed group, in the writer's own transaction. */
export async function recordLateSaleRouting(
  db: { auditLog: { create(args: any): Promise<unknown> } },
  params: { tenantId: string; invoiceId: string; routed: RoutedPeriod[] },
): Promise<void> {
  for (const g of params.routed) {
    await db.auditLog.create({
      data: {
        tenantId: params.tenantId,
        userId: null,
        action: AUDIT_ACTIONS.REGULATED_SALE_BOOKED_LATE,
        entityType: "Invoice",
        entityId: params.invoiceId,
        meta: {
          invoiceId: params.invoiceId,
          categoryId: g.trackedCategoryId,
          originalPeriod: g.originalPeriod,
          bookedPeriod: g.bookedPeriod,
          rows: g.rows,
        },
      },
    });
  }
}

/**
 * (a) the edit guard: refuse when a SALE the edit would move sits in a locked period. `lineIds` narrows it to
 * the lines the edit actually changes (the order lines or invoice lines named): a change to one regulated line
 * must not freeze the order's other lines. A booked line that is already square (fully reversed or superseded)
 * does not count. The caller decides WHICH edits are money-bearing (a note or a delivery date never calls this).
 */
export async function assertSalesNotLockedForEdit(
  db: LockDb,
  where: {
    /** Explicit, never taken from the client: the bulk preflight passes a client that is not tenant-scoped. */
    tenantId: string;
    orderId?: string;
    invoiceId?: string;
    lineIds?: { orderItemIds?: string[]; invoiceItemIds?: string[] };
  },
): Promise<void> {
  // Cheap exit for the overwhelmingly common tenant: nothing is locked, so no ledger read at all.
  if (!db.regulatedFiling?.findMany || !db.regulatedSalesLedger?.findMany) return;
  if (!(await anyLockedFiling(db, where.tenantId))) return;
  const { lineIds, ...scope } = where;
  const rows = await db.regulatedSalesLedger.findMany({
    where: {
      ...scope,
      entryType: { in: ["SALE", "REVERSAL"] },
      ...(lineIds?.orderItemIds ? { orderItemId: { in: lineIds.orderItemIds } } : {}),
      ...(lineIds?.invoiceItemIds ? { invoiceItemId: { in: lineIds.invoiceItemIds } } : {}),
    },
    select: {
      trackedCategoryId: true,
      periodBucket: true,
      orderItemId: true,
      invoiceItemId: true,
      qty: true,
      netSales: true,
      categoryTax: true,
    },
  });
  // Net per booked line and bucket: a sale that has since been fully reversed in that bucket is not at stake.
  const net = new Map<string, { ref: BucketRef; qty: number; money: number }>();
  for (const r of rows) {
    const key = `${r.orderItemId ?? r.invoiceItemId ?? ""}|${r.trackedCategoryId}|${r.periodBucket}`;
    const cur = net.get(key) ?? {
      ref: { trackedCategoryId: r.trackedCategoryId, periodBucket: r.periodBucket },
      qty: 0,
      money: 0,
    };
    cur.qty += Number(r.qty);
    cur.money += Number(r.netSales) + Number(r.categoryTax);
    net.set(key, cur);
  }
  const live = [...net.values()]
    .filter((n) => Math.abs(n.qty) >= 0.0005 || Math.abs(n.money) >= 0.005)
    .map((n) => n.ref);
  const hit = (await lockedFilingsCovering(db, live, where.tenantId))[0];
  if (!hit) return;
  throw new ConflictException({
    code: API_ERROR_CODES.FILED_PERIOD_LOCKED,
    message:
      `This change would move money in the ${hit.filing.periodKey} period, which is filed and locked. ` +
      `Record a return or a credit memo instead (it books into the current period).`,
    filingId: hit.filing.id,
    periodKey: hit.filing.periodKey,
  });
}

/**
 * Is this order-edit payload MONEY-bearing for the edit guard? A replace-all, a new line, a substitute, a
 * strike-off, or any change to a quantity / split / unit / price is. A note, an override reason or a
 * substitution note alone is not: it proceeds (and, with the changed-only ledger re-sync, writes no ledger rows).
 */
export function isMoneyBearingEdit(
  dto: {
    replaceAll?: boolean | null;
    items?: Array<Record<string, unknown>> | null;
  },
  role?: string,
): boolean {
  if (dto.replaceAll === true) return true;
  // Any edit that will delete and re-create the lines is money-bearing, whatever it carries: judged by the
  // SAME predicate `updateOrderItems` branches on (a buyer / driver `items: []` still runs deleteMany).
  if (role !== undefined && editReplacesLines(dto, role)) return true;
  const moneyKeys = [
    "qty",
    "boxes",
    "pieces",
    "unitLabel",
    "unitPrice",
    "discount",
    "substituteProductId",
  ];
  return (dto.items ?? []).some(
    (i) =>
      !i.id || // a new line
      i.action === "CANCEL" ||
      i.action === "DELETE" ||
      moneyKeys.some((k) => i[k] !== undefined && i[k] !== null),
  );
}

/**
 * The order-edit guard in one call: refuse (409 FILED_PERIOD_LOCKED) a MONEY-bearing edit to an order whose
 * regulated SALE rows are booked into a LOCKED filing period. A note, an override reason or a delivery date
 * proceeds; a return or a credit note is not an edit and books today.
 *
 * B297 PR5 (D4a), SA-819 MUST 4: `updateOrderItems` calls it after the revision check, so an editor on an
 * outdated order meets the 409 for the stale revision first. It asks the service's own replace predicate
 * (role + diff shape), so an `items: []` buyer / driver replace, which still runs deleteMany, is judged as
 * the money-bearing edit it is.
 */
export async function assertOrderEditNotLocked(
  db: LockDb,
  orderId: string,
  dto: Parameters<typeof isMoneyBearingEdit>[0],
  ctx: { tenantId: string; role?: string },
): Promise<void> {
  if (!isMoneyBearingEdit(dto, ctx.role)) return;
  // A request path with no business (an unimpersonated platform admin) is a client error, not an internal fault.
  if (!ctx.tenantId) throw new ForbiddenException("This edit needs a business session");
  // A diff payload that names only existing lines (no replace-all, no new line) can only move THOSE lines.
  const items = dto.items ?? [];
  const named =
    !editReplacesLines(dto, ctx.role) &&
    dto.replaceAll !== true &&
    items.length > 0 &&
    items.every((i) => typeof i.id === "string" && i.id);
  await assertSalesNotLockedForEdit(db, {
    tenantId: ctx.tenantId,
    orderId,
    ...(named ? { lineIds: { orderItemIds: items.map((i) => String(i.id)) } } : {}),
  });
}
