import { INVOICE_CUSTOMER_MOVE_EMPTIED_SKIP_REASON } from "@routeflow/types";
import type { RouteRun, RouteRunStop } from "@/lib/api/routes";

export const NO_STOPS = "No stops";

/** W-3620: a customer change took this stop's last order away, so nobody was visited and nobody has to be. */
export const isEmptiedByMove = (s: Pick<RouteRunStop, "status" | "skipReason">): boolean =>
  s.status === "SKIPPED" && s.skipReason === INVOICE_CUSTOMER_MOVE_EMPTIED_SKIP_REASON;

/** A run's stop counts, the one place. A stop emptied by a move is in none; any other skipped stop is `done`. */
export function runStopCounts(run: Pick<RouteRun, "stops" | "_count">) {
  const stops = run.stops ?? [];
  const emptied = stops.filter(isEmptiedByMove).length;
  const completed = stops.filter((s) => s.status === "COMPLETED").length;
  const skipped = stops.filter((s) => s.status === "SKIPPED").length - emptied;
  return {
    total: (run._count?.stops ?? stops.length) - emptied,
    completed,
    done: completed + skipped,
  };
}
