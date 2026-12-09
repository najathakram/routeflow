import * as React from "react";

/** The hour (0-23) at `ms` on the clock of `zone`. */
function hourInZone(ms: number, zone: string): number {
  const h = new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone: zone })
    .formatToParts(ms)
    .find((p) => p.type === "hour")?.value;
  return Number(h) % 24;
}

/** W-1497 B2: the greeting for the business's hour (UTC while the zone is unknown or unset), re-read each minute. */
export function useGreeting(zone: string | undefined): string {
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);
  const hour = hourInZone(now, zone ?? "UTC");
  return hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
}
