import { startOfCalendarDay } from "../common/calendar-date";
import { startOfUtcDay } from "../common/utc-day";

/** The UTC hours a business's own run can have. The cron text on `runDailyOrders` says these and the catch-up hour (pinned in own-day.spec). */
export const STANDING_RUN_HOURS = [6, 8, 10];

/** One more run that only catches up. Not in the list above: `runHourFor` would make it a business's own hour, with no catch-up after it. */
export const STANDING_CATCH_UP_HOUR = 12;

/** The hour of a business's own run for `day` (a UTC midnight): the first at which its own calendar shows that day. */
export const runHourFor = (day: Date, zone: string | null): number =>
  STANDING_RUN_HOURS.find(
    (hour) => startOfCalendarDay(new Date(day.getTime() + hour * 3_600_000), zone) >= day,
  ) ?? 10;

/**
 * W-3673: whether the run at `tick` takes a business. Its own run does; a later one does too, while the business's calendar
 * still shows that day, and then `missed` is when its own run should have been.
 */
export const runTurn = (tick: Date, zone: string | null): { missed?: Date } | null => {
  const day = startOfUtcDay(tick);
  const own = runHourFor(day, zone);
  if (tick.getUTCHours() === own) return {};
  const late = tick.getUTCHours() > own && +startOfCalendarDay(tick, zone) === +day;
  return late ? { missed: new Date(day.getTime() + own * 3_600_000) } : null;
};

/** The key a template's run leaves for `day`, whether it made an order or not. */
export const runDayKey = (templateId: string, day: Date): string =>
  `${templateId}:${day.toISOString().slice(0, 10)}`;
