import { BadRequestException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
// Type-only: @routeflow/types has no compiled entry, so a value import would crash `node dist/main.js`.
import type {
  ExpiringStockResponse,
  ExpiringStockRow,
  PoLotExpiry,
  PurchaseOrderLotExpiryInput,
} from "@routeflow/types";
import { addDays } from "@routeflow/pricing";
import { calendarDateFromIso, calendarFieldStamp, tenantTodayDay } from "../common/calendar-date";

/**
 * W-2481: the one file that reads StockLot for expiry dates, and the pure figures built from them. A sale never lowers a
 * lot's quantity here, so no figure below claims to know which units were sold: two are provable limits, one is an
 * estimate that says so. Quantities are pieces.
 */

export const EXPIRY_WINDOW_DAYS = 30;
const EXPIRY_ROW_LIMIT = 50;
const EXPIRY_CANDIDATE_CAP = 500;
/** A typed day more than 5 years back or 10 years ahead is a typo, not stock. */
const EXPIRY_PAST_DAYS = 1826;
const EXPIRY_FUTURE_DAYS = 3652;

export interface ExpiryLot {
  purchaseDate: Date;
  createdAt: Date;
  qty: Prisma.Decimal;
  expiryDay: string | null;
}

export type ExpiryFigures = Omit<ExpiringStockRow, "productId" | "name" | "onHand">;

/** A StockLot row as an `ExpiryLot` (the day is the DATE column's literal day, never shifted by a zone). */
export const toExpiryLot = (l: {
  purchaseDate: Date;
  createdAt: Date;
  qty: Prisma.Decimal;
  expiryDate?: Date | null;
}): ExpiryLot => ({
  purchaseDate: l.purchaseDate,
  createdAt: l.createdAt,
  qty: l.qty,
  expiryDay: l.expiryDate ? calendarDateFromIso(l.expiryDate) : null,
});

/** Newest receipt first, each taking what is still needed to cover `onHand`: the lots an oldest-sells-first rotation leaves. */
function newestFirstWalk(onHand: Prisma.Decimal, lots: ExpiryLot[]) {
  const sorted = [...lots].sort(
    (a, b) =>
      b.purchaseDate.getTime() - a.purchaseDate.getTime() ||
      b.createdAt.getTime() - a.createdAt.getTime(),
  );
  let need = onHand;
  const reached: { lot: ExpiryLot; take: Prisma.Decimal }[] = [];
  for (const lot of sorted) {
    if (need.lte(0)) break;
    const take = Prisma.Decimal.min(lot.qty, need);
    if (take.lte(0)) continue;
    need = need.sub(take);
    reached.push({ lot, take });
  }
  return reached;
}

const earliest = (days: string[]) =>
  days.reduce<string | null>((m, d) => (m && m < d ? m : d), null);
const sum = (xs: Prisma.Decimal[]) => xs.reduce((t, x) => t.add(x), new Prisma.Decimal(0));

/** null when onHand is 0 or less, or no dated lot falls on or before `cutoffDay`. Pure. */
export function expiryFigures(
  onHand: Prisma.Decimal,
  lots: ExpiryLot[],
  todayDay: string,
  cutoffDay: string,
): ExpiryFigures | null {
  const dated = lots.filter((l): l is ExpiryLot & { expiryDay: string } => l.expiryDay != null);
  const inWindow = dated.filter((l) => l.expiryDay <= cutoffDay);
  if (onHand.lte(0) || inWindow.length === 0) return null;
  const reached = newestFirstWalk(onHand, lots).filter((r) => inWindow.includes(r.lot as never));
  const likely = reached.map((r) => r.lot.expiryDay as string);
  return {
    earliestExpiry: earliest(inWindow.map((l) => l.expiryDay)) as string,
    receiptsInWindow: inWindow.length,
    pastDateReceipts: inWindow.filter((l) => l.expiryDay < todayDay).length,
    mayRemainUpTo: Prisma.Decimal.min(sum(inWindow.map((l) => l.qty)), onHand).toNumber(),
    noDateAtLeast: Prisma.Decimal.max(0, onHand.sub(sum(dated.map((l) => l.qty)))).toNumber(),
    likelyIfOldestFirst: sum(reached.map((r) => r.take)).toNumber(),
    likelyExpiry: earliest(likely),
  };
}

/** The earliest date among the lots the newest-first walk reaches over `onHand`, else null. Pure. */
export function oldestReachedExpiry(onHand: Prisma.Decimal, lots: ExpiryLot[]): string | null {
  if (!lots.some((l) => l.expiryDay)) return null;
  return earliest(
    newestFirstWalk(onHand, lots).flatMap((r) => (r.lot.expiryDay ? [r.lot.expiryDay] : [])),
  );
}

/** A real calendar day within [today - 5 years, today + 10 years], else a 400. A past day inside the range is accepted. */
export function assertExpiryDay(raw: string, todayDay: string): Date {
  const stamp = calendarFieldStamp(raw, "expiryDate");
  const day = calendarDateFromIso(stamp);
  if (day < addDays(todayDay, -EXPIRY_PAST_DAYS) || day > addDays(todayDay, EXPIRY_FUTURE_DAYS))
    throw new BadRequestException("That expiry date is too far from today.");
  return stamp;
}

/** A PO edit's `lotExpiry` as one write per product: a repeated product is a 400, each day checked. */
export function lotExpiryWrites(
  entries: PurchaseOrderLotExpiryInput[],
  todayDay: string,
): Map<string, Date | null> {
  const writes = new Map<string, Date | null>();
  for (const e of entries) {
    if (writes.has(e.productId))
      throw new BadRequestException("A product can appear once in lotExpiry.");
    writes.set(e.productId, e.expiryDate == null ? null : assertExpiryDay(e.expiryDate, todayDay));
  }
  return writes;
}

/** Date-only writes on this PO's lots, under the PO lock. A product with no lot on this order is a 400 (the tx rolls back). */
export async function setPoLotExpiry(
  tx: Pick<Prisma.TransactionClient, "stockLot">,
  poNumber: string,
  writes: Map<string, Date | null>,
): Promise<void> {
  // An undefined where key is dropped by Prisma, and the update would then re-date every lot.
  if (!poNumber) throw new BadRequestException("A purchase order number is required.");
  for (const [productId, expiryDate] of writes) {
    if (!productId) throw new BadRequestException("A product is required.");
    const { count } = await tx.stockLot.updateMany({
      where: { reference: poNumber, productId },
      data: { expiryDate },
    });
    if (count === 0) throw new BadRequestException("That product was not received on this order.");
  }
}

/** Per product on this PO: its earliest lot date and how many different dates its lots carry. */
export async function poLotExpiry(
  db: Pick<Prisma.TransactionClient, "stockLot">,
  poNumber: string,
  productIds: string[],
): Promise<PoLotExpiry[]> {
  const lots =
    (await db.stockLot.findMany({
      where: { reference: poNumber, productId: { in: productIds }, expiryDate: { not: null } },
      select: { productId: true, expiryDate: true },
    })) ?? [];
  const byProduct = new Map<string, Set<string>>();
  for (const l of lots) {
    const days = byProduct.get(l.productId) ?? new Set<string>();
    days.add(calendarDateFromIso(l.expiryDate));
    byProduct.set(l.productId, days);
  }
  return [...byProduct].map(([productId, days]) => ({
    productId,
    expiryDate: earliest([...days]) as string,
    distinctDates: days.size,
  }));
}

/** The tenant's "Expiring soon" list. `tenant.timezone` is the resolved zone (tenantTimeZone), read once per report. */
export async function listExpiring(
  db: any,
  tenant: { timezone: string | null },
): Promise<ExpiringStockResponse> {
  const todayDay = tenantTodayDay(tenant.timezone);
  const cutoffDay = addDays(todayDay, EXPIRY_WINDOW_DAYS);
  const cutoff = new Date(`${cutoffDay}T00:00:00.000Z`);
  const head = { todayDay, withinDays: EXPIRY_WINDOW_DAYS };

  const candidates: { productId: string }[] = await db.stockLot.groupBy({
    by: ["productId"],
    where: { expiryDate: { not: null, lte: cutoff } },
    _max: { expiryDate: true },
    orderBy: { _max: { expiryDate: "desc" } },
    take: EXPIRY_CANDIDATE_CAP + 1,
  });
  const truncated = candidates.length > EXPIRY_CANDIDATE_CAP;
  const ids = candidates.slice(0, EXPIRY_CANDIDATE_CAP).map((c) => c.productId);
  if (ids.length === 0) {
    const anyDated = await db.stockLot.findFirst({
      where: { expiryDate: { not: null } },
      select: { id: true },
    });
    return { ...head, hasDatedStock: anyDated != null, truncated: false, rows: [] };
  }

  const [products, lots] = await Promise.all([
    db.product.findMany({
      where: { id: { in: ids }, currentStock: { gt: 0 } },
      select: { id: true, name: true, currentStock: true },
    }),
    db.stockLot.findMany({
      where: { productId: { in: ids } },
      select: { productId: true, qty: true, purchaseDate: true, createdAt: true, expiryDate: true },
    }),
  ]);
  const lotsOf = new Map<string, ExpiryLot[]>();
  for (const l of lots)
    lotsOf.set(l.productId, [...(lotsOf.get(l.productId) ?? []), toExpiryLot(l)]);

  const rows: ExpiringStockRow[] = [];
  for (const p of products) {
    const onHand = new Prisma.Decimal(p.currentStock);
    const figures = expiryFigures(onHand, lotsOf.get(p.id) ?? [], todayDay, cutoffDay);
    if (figures)
      rows.push({ productId: p.id, name: p.name, onHand: onHand.toNumber(), ...figures });
  }
  // Rows with an estimate first, by its date; then the rest by their earliest date; then name.
  const key = (r: ExpiringStockRow) =>
    r.likelyIfOldestFirst > 0 ? `0${r.likelyExpiry}` : `1${r.earliestExpiry}`;
  rows.sort((a, b) => key(a).localeCompare(key(b)) || a.name.localeCompare(b.name));
  return { ...head, hasDatedStock: true, truncated, rows: rows.slice(0, EXPIRY_ROW_LIMIT) };
}
