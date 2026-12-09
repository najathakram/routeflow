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

/**
 * W-1497 B2: the greeting for the business's hour, re-read each minute. `null` until /settings has answered, so a cold
 * load never prints a word in the wrong zone and then flips (R-2858); once loaded, an unset zone is the API's UTC and a
 * failed re-read keeps the zone it has (R-2857). Only when /settings never answered does the browser's hour stand in.
 */
export function useGreeting(q: {
  zone: string | undefined;
  loaded: boolean;
  isError: boolean;
}): string | null {
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);
  if (!q.loaded && !q.isError) return null;
  const hour = q.loaded ? hourInZone(now, q.zone ?? "UTC") : new Date(now).getHours();
  return hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
}
