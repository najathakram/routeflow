import { useQuery } from "@tanstack/react-query";
import { calendarDateFromIso, calendarDayInZone } from "./calendar-date";
import { fmtCalendarDate, fmtDate } from "./formatting";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * A calendar day ("YYYY-MM-DD", e.g. the server's tenant-zone `lastDay`) as "Sep 26"; a year other than this one adds it
 * ("Dec 31, 2025"). Built from the parts, never through `new Date(string)`, so no time zone can move the day. Anything
 * else is null.
 */
export function formatDayLabel(
  day: string | null | undefined,
  now: Date = new Date(),
): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day ?? "");
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const date = Number(m[3]);
  if (month < 1 || month > 12 || date < 1 || date > 31) return null;
  const base = `${MONTHS[month - 1]} ${date}`;
  return year === now.getFullYear() ? base : `${base}, ${year}`;
}

/** A stored date as the BUSINESS's calendar day; null before the zone is known or for an invalid date. */
function useStoredDay(): (d: Date) => string | null {
  // The business's zone from the shared ["settings"] read, never a fetch of its own: a chip must not add a request. The
  // forms that show chips already hold it (their dates read the tenant day); before it is there the browser's day stands.
  const { data } = useQuery<{ timezone?: string | null }>({
    queryKey: ["settings"],
    enabled: false,
  });
  // Settings answered: the stored zone, else the API's own default (FALLBACK_ZONE, apps/api/src/common/tenant-time-zone.ts:19),
  // so a business with no zone reads the UTC day the server ranks `lastDay` on. An invalid zone reads UTC inside calendarDayInZone.
  const zone = data ? data.timezone || "UTC" : undefined;
  return (d) => {
    // the server's collectedDayOf rule (apps/api/src/common/calendar-date.ts:306): a day stamp (00:00:00.000Z, how a
    // date-only issueDate is stored) keeps its literal date in every zone; a real instant takes the business's day
    return Number.isNaN(d.getTime())
      ? null
      : d.toISOString().endsWith("T00:00:00.000Z")
        ? calendarDateFromIso(d)
        : zone
          ? calendarDayInZone(zone, d)
          : null;
  };
}

/**
 * A sale timestamp (ISO) as the label of the BUSINESS's day. The business's zone is the one the server ranks a remembered
 * price's `lastDay` in, so a chip and a source line for one sale always name the same day. Before settings load it falls back to the browser's own day, as before.
 */
export function useIsoDayLabel(): (iso: string) => string {
  const dayOf = useStoredDay();
  return (iso) => {
    const d = new Date(iso);
    const day = dayOf(d);
    const tenant = day ? formatDayLabel(day) : null;
    return (
      tenant ??
      d.toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        ...(d.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }),
      })
    );
  };
}

/**
 * The same day as `fmtDate` writes it ("Mar 30, 2026"), for the payment tables (W-3064): the row then names the day the
 * report filters on. The year stays, these tables are exported as CSV. Before settings load it is `fmtDate`, as before.
 */
export function useIsoDate(): (iso?: string | null) => string {
  const dayOf = useStoredDay();
  return (iso) => {
    const day = iso ? dayOf(new Date(iso)) : null;
    return day ? fmtCalendarDate(day) : fmtDate(iso);
  };
}
