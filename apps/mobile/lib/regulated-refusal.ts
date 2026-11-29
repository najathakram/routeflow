import { regulatedPodRefusalLine } from "@routeflow/types/regulated-pod-copy";

/**
 * B149 / B186 (SA-1418 R6): what the stop payment screen does when completing a stop is refused with
 * 400 `REGULATED_POD_REQUIRED` and a known `reason`. The server's live requirement moved after the driver loaded the stop
 * (a category was flagged, or a late order was linked), so the payload this screen holds is stale. The plan:
 *
 *   - say the SA-C line for the reason (shared with web, packages/types/regulated-pod-copy.ts);
 *   - refetch the run (the stop payload now carries the live age / ID flags), and the active run;
 *   - go to the stop screen, which renders the "Age & identity" block from that payload.
 *
 * Nothing here touches the POD capture store: the photos and the signature the driver already took survive
 * (the store is cleared only after a completion succeeds). A refusal with no known reason returns null, and the
 * caller keeps its generic refusal path.
 *
 * Pure: no React, no navigation, no network.
 */
export interface RegulatedRefusalPlan {
  line: string;
  /** TanStack Query keys to invalidate (refetch) so the stop payload carries the live flags. */
  invalidate: ReadonlyArray<readonly string[]>;
  /** The stop screen route, where the age / ID block renders. */
  stopPath: string;
}

export function regulatedRefusalPlan(
  err: unknown,
  stopId: string,
  runId: string | undefined,
): RegulatedRefusalPlan | null {
  const line = regulatedPodRefusalLine(err);
  if (!line) return null;
  return {
    line,
    invalidate: [...(runId ? [["route-runs", runId] as const] : []), ["route-runs", "active"]],
    stopPath: `/route/stop/${stopId}`,
  };
}
