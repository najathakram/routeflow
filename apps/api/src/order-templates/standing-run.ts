import { startOfCalendarDay } from "../common/calendar-date";

/** The UTC hours of the daily runs. The cron text on `runDailyOrders` says the same (pinned in own-day.spec). */
export const STANDING_RUN_HOURS = [6, 8, 10];

/** The one run that makes a business's orders for `day` (a UTC midnight): the first at which its own calendar shows that day. */
export const runHourFor = (day: Date, zone: string | null): number =>
  STANDING_RUN_HOURS.find(
    (hour) => startOfCalendarDay(new Date(day.getTime() + hour * 3_600_000), zone) >= day,
  ) ?? 10;
