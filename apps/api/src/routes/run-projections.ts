/**
 * B785/SA-116 then B810/SA-130a: the two additive per-stop projections every RUN_STOP_INCLUDE-
 * derived read needs — line-item `deliveredSoFar` (run-delivered-so-far.ts) and order-level
 * `payableInvoices` (run-invoice-balance.ts) — chained in ONE call so the 4 call sites
 * (findAllRuns/findOneRun ×2/findMyRuns, routes.service.ts) can't drift on ordering or grow the
 * file's own size-ratchet footprint with 4 near-duplicate chains.
 *
 * B149 / B186 (SA-1418): a third projection, `withLiveRegulatedFlags`, rides the same chain, so every
 * run read shows an OPEN stop's age/ID requirement as the server will enforce it at completion.
 */
import { stopRegulatedRequirements, type RegulatedDeliveryDb } from "../common/regulated-delivery";
import { withDeliveredSoFar, withDeliveredSoFarForRunsPage } from "./run-delivered-so-far";
import { withPayableInvoices, withPayableInvoicesForRuns } from "./run-invoice-balance";

/** `withPayableInvoices` for a flat orders array (no stop wrapper) — findOneRun's legacy-fallback
 *  branch (call site 2 of 4) has bare orders, not stops, so it wraps/unwraps a single pseudo-stop. */
export async function withPayableInvoicesFlat<TOrder extends { id: string }>(
  db: Parameters<typeof withPayableInvoices>[0],
  orders: TOrder[],
) {
  const [{ orders: withBalances }] = await withPayableInvoices(db, [{ orders }]);
  return withBalances;
}

const OPEN_STOP_STATUSES = new Set(["PENDING", "IN_PROGRESS"]);

/**
 * Replace the persisted `ageCheckRequired` / `identityCheckRequired` on each OPEN stop with the live
 * answer (stopRegulatedRequirements). A COMPLETED or SKIPPED stop keeps its stored pair: that is the
 * record of what was enforced. One query for a tenant with no gated category.
 */
export async function withLiveRegulatedFlags<TStop extends { id: string; status?: string }>(
  db: unknown,
  stops: TStop[],
): Promise<TStop[]> {
  const open = stops.filter((s) => s.status !== undefined && OPEN_STOP_STATUSES.has(s.status));
  if (open.length === 0) return stops;
  const live = await stopRegulatedRequirements(db as RegulatedDeliveryDb, {
    stopIds: open.map((s) => s.id),
  });
  return stops.map((s) => {
    const r = OPEN_STOP_STATUSES.has(s.status ?? "") ? live.get(s.id) : undefined;
    return r ? { ...s, ageCheckRequired: r.requiresAge, identityCheckRequired: r.requiresId } : s;
  });
}

export async function withRunStopProjections<
  TLine extends { id: string },
  TOrder extends { id: string; lineItems?: TLine[] | null },
  TStop extends { id: string; orders?: TOrder[] | null },
>(
  db: Parameters<typeof withDeliveredSoFar>[0] & Parameters<typeof withPayableInvoices>[0],
  stops: TStop[],
) {
  return withPayableInvoices(
    db,
    await withDeliveredSoFar(db, await withLiveRegulatedFlags(db, stops)),
  );
}

export async function withRunStopProjectionsForRunsPage<
  TLine extends { id: string },
  TOrder extends { id: string; lineItems?: TLine[] | null },
  TStop extends { id: string; orders?: TOrder[] | null },
  TRun extends { stops: TStop[] },
>(
  db: Parameters<typeof withDeliveredSoFarForRunsPage>[0] &
    Parameters<typeof withPayableInvoicesForRuns>[0],
  runs: TRun[],
) {
  const live = await withLiveRegulatedFlags(
    db,
    runs.flatMap((r) => r.stops),
  );
  const byId = new Map(live.map((st) => [st.id, st]));
  const withFlags = runs.map((r) => ({ ...r, stops: r.stops.map((st) => byId.get(st.id) ?? st) }));
  return withPayableInvoicesForRuns(db, await withDeliveredSoFarForRunsPage(db, withFlags));
}

/** W-2480: the driver fields the run list returns; the vehicle ones feed the routes page's vehicle badge. */
export const RUN_LIST_DRIVER_SELECT = {
  id: true,
  contactName: true,
  vehicleMake: true,
  vehicleModel: true,
  vehicleColour: true,
  vehiclePlate: true,
  user: { select: { username: true } },
} as const;
