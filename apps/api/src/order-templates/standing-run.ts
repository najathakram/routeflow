import type { Prisma } from "@prisma/client";
import { startOfCalendarDay } from "../common/calendar-date";

/** The UTC hours of the daily runs. The cron text on `runDailyOrders` says the same (pinned in own-day.spec). */
export const STANDING_RUN_HOURS = [6, 8, 10];

const atHour = (day: Date, hour: number) => new Date(day.getTime() + hour * 3_600_000);

/** The one run that makes a business's orders for `day` (a UTC midnight): the first at which its own calendar shows that day. */
export const runHourFor = (day: Date, zone: string | null): number =>
  STANDING_RUN_HOURS.find((hour) => startOfCalendarDay(atHour(day, hour), zone) >= day) ?? 10;

/** "Already made for `day`". Pressed late in the evening before (after 06:00 UTC, dated that evening) is not this day's. */
export const madeForDay = (day: Date) =>
  ({
    createdAt: { gte: day },
    OR: [{ createdAt: { lt: atHour(day, 6) } }, { requestedDeliveryDate: { gte: day } }],
  }) satisfies Prisma.OrderWhereInput;
