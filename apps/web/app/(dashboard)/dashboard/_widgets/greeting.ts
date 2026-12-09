import * as React from "react";

/** The hour (0-23) at `ms` on the clock of `zone`. */
function hourInZone(ms: number, zone: string): number {
  const h = new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone: zone })
    .formatToParts(ms)
    .find((p) => p.type === "hour")?.value;
  return Number(h) % 24;
}

/**
 * W-1497 B2: the greeting for the business's hour, re-read each minute. `null` until /settings has answered, so a cold
 * load never prints a word in the wrong zone and then flips (R-2858); once answered, an unset zone is the API's UTC. If
 * /settings fails, the browser's own hour is the best guess left.
 */
export function useGreeting(q: {
  zone: string | undefined;
  answered: boolean;
  isError: boolean;
}): string | null {
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);
  if (!q.answered && !q.isError) return null;
  const hour = q.answered ? hourInZone(now, q.zone ?? "UTC") : new Date(now).getHours();
  return hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
}
