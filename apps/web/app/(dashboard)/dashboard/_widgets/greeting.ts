import * as React from "react";

/** The hour (0-23) at `ms` on the clock of `zone`; UTC for a zone Intl does not know, never a throw. */
function hourInZone(ms: number, zone: string): number {
  try {
    const h = new Intl.DateTimeFormat("en-US", {
      hour: "numeric",
      hourCycle: "h23",
      timeZone: zone,
    })
      .formatToParts(ms)
      .find((p) => p.type === "hour")?.value;
    return Number(h) % 24;
  } catch {
    return new Date(ms).getUTCHours();
  }
}

const ZONE_KEY = "rf.dashboard.lastZone.";

/** The zone /settings last gave this browser for this tenant; storage can throw (private mode), so null then. */
function storedZone(tenantId: string | null | undefined): string | null {
  if (!tenantId) return null;
  try {
    return window.localStorage.getItem(ZONE_KEY + tenantId) || null;
  } catch {
    return null;
  }
}

/**
 * W-1497 B2: the greeting for the business's hour, re-read each minute. `null` until /settings has answered, so a cold
 * load never prints a word in the wrong zone and then flips (R-2858); once loaded, an unset zone is the API's UTC and a
 * failed re-read keeps the zone it has (R-2857). Only when /settings never answered does the browser's hour stand in.
 * While /settings is slow, the zone it last gave this tenant on this browser stands in; the server's zone always wins.
 */
export function useGreeting(
  q: {
    zone: string | undefined;
    loaded: boolean;
    isError: boolean;
  },
  tenantId?: string | null,
): string | null {
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);
  React.useEffect(() => {
    if (!q.loaded || !q.zone || !tenantId) return;
    try {
      window.localStorage.setItem(ZONE_KEY + tenantId, q.zone);
    } catch {
      /* storage unavailable: the next cold load waits for /settings */
    }
  }, [q.loaded, q.zone, tenantId]);
  const [remembered] = React.useState(() => (q.loaded ? null : storedZone(tenantId)));
  if (!q.loaded && !q.isError && !remembered) return null;
  const hour = q.loaded
    ? hourInZone(now, q.zone ?? "UTC")
    : remembered && !q.isError
      ? hourInZone(now, remembered)
      : new Date(now).getHours();
  return hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
}
