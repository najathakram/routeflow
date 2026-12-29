import type { Prisma } from "@prisma/client";
import { calendarDayRange, collectedInPeriod, localInstantRange } from "../common/calendar-date";
import type { ListMovementsDto } from "./dto/list-movements.dto";

/**
 * The ONE `StockMovement` where-clause of a movements query: the list and the CSV export both build it
 * here, so the same filters can never return different rows (CSV-3).
 *
 * B562: the date filter is on `effectiveAt` (the accounting date a backdated movement carries);
 * `createdAt` is write-once insertion time. W-3064: from and to are the business's days (`zone`); a typed day stays that day.
 */
export function buildMovementsWhere(
  query: Pick<ListMovementsDto, "productId" | "type" | "reference" | "from" | "to">,
  zone?: string | null,
): Prisma.StockMovementWhereInput {
  const where: Prisma.StockMovementWhereInput = {};
  if (query.productId) where.productId = query.productId;
  if (query.type) where.type = query.type;
  if (query.reference) where.reference = query.reference;
  if (query.from || query.to) {
    where.OR = collectedInPeriod("effectiveAt", {
      days: calendarDayRange(query.from, query.to),
      instants: localInstantRange(query.from, query.to, zone),
    });
  }
  return where;
}
