import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { ColumnDef } from "@tanstack/react-table";
import { ArrowRight } from "lucide-react";
import { Badge, Card, EmptyState, Table } from "@routeflow/ui/web";
import { fmtCalendarDate } from "@/lib/formatting";
import { useRouteRuns, type RouteRun } from "@/lib/api/routes";
import type { DashboardWidgetCtx } from "./ctx";
import { useTenantTimeZoneQuery } from "@/lib/tenant-timezone";
import { PanelLoadError } from "./shared";
import { POLL, ROUTE_RUNS_PARAMS } from "./use-dashboard-queries";

const ROUTE_RUNS_MIN_H = "min-h-[455px]";

/**
 * A start instant as the business's own clock time (W-1497 B2); UTC while the zone is unset or unknown. `zone: null`
 * means /settings never answered: the browser's own zone is the best guess left (R-2858, R-2857).
 */
function startTimeInZone(iso: string, zone: string | null | undefined): string {
  const at = (timeZone: string | undefined) =>
    new Date(iso).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", timeZone });
  try {
    return at(zone === null ? undefined : (zone ?? "UTC"));
  } catch {
    return at("UTC"); // a zone Intl does not know: UTC, never a throw (as the lib zone formatters do)
  }
}

// Built once per zone (see RouteRunsSlot), so the table's column refs stay stable.
const routeColumnsFor = (zone: string | null | undefined): ColumnDef<RouteRun, unknown>[] => [
  {
    accessorKey: "route.name",
    header: "Route",
    cell: ({ row }) => (
      <span className="font-medium text-navy">{row.original.route?.name ?? "—"}</span>
    ),
  },
  {
    id: "driver",
    header: "Driver",
    cell: ({ row }) => (
      <span className="text-navy/70">{row.original.driver?.contactName ?? "Unassigned"}</span>
    ),
  },
  {
    accessorKey: "status",
    header: "Status",
    cell: ({ row }) => <Badge status={row.original.status} />,
  },
  {
    id: "stops",
    header: "Stops",
    enableSorting: false,
    cell: ({ row }) => {
      const stops = row.original.stops ?? [];
      const done = stops.filter((s) => s.status === "COMPLETED").length;
      const total = row.original._count?.stops ?? stops.length;
      return (
        <span className="mono text-sm text-navy/70">
          {done}/{total}
        </span>
      );
    },
  },
  {
    id: "startTime",
    header: "Start",
    enableSorting: false,
    cell: ({ row }) => (
      <span className="text-navy/70">
        {row.original.startedAt
          ? startTimeInZone(row.original.startedAt, zone)
          : row.original.scheduledDate
            ? fmtCalendarDate(row.original.scheduledDate)
            : "—"}
      </span>
    ),
  },
];

/** Panel heading; the registry reuses it as the customize-panel title so they cannot drift. */
export const ROUTE_RUNS_TITLE = "Active route runs";

/**
 * Active route runs (scheduled and on the road). `/route-runs` is add-on gated server-side (403 without a dispatch
 * add-on), so the 30 s poll is off unless the add-on is on AND the tile is allowed (`ready`).
 */
export function RouteRunsSlot({ ctx, ready }: { ctx: DashboardWidgetCtx; ready: boolean }) {
  const router = useRouter();
  const { routesAccess } = ctx;
  const zoneQ = useTenantTimeZoneQuery(ready && routesAccess);
  const zone = zoneQ.isError && !zoneQ.loaded ? null : zoneQ.zone;
  const columns = React.useMemo(() => routeColumnsFor(zone), [zone]);
  const { data, isLoading, isError, isFetching, errorUpdateCount, refetch } = useRouteRuns(
    ROUTE_RUNS_PARAMS,
    {
      ...POLL,
      enabled: ready && routesAccess,
    },
  );
  const failed = !data && (isError || errorUpdateCount > 0);
  const waiting = !ready || !routesAccess || (isLoading && !failed);
  return (
    <Card className={waiting ? ROUTE_RUNS_MIN_H : undefined}>
      <div className="mb-4 flex items-center justify-between">
        <h3 className="text-base font-semibold text-navy">{ROUTE_RUNS_TITLE}</h3>
        <Link
          href="/routes"
          className="flex items-center gap-1 text-xs font-medium text-brand-500 hover:underline"
        >
          All routes <ArrowRight className="h-3 w-3" />
        </Link>
      </div>
      {waiting ? (
        <div key="runs-skeleton" className="animate-pulse space-y-3 py-4">
          {[1, 2, 3].map((i) => (
            <div key={i} className="h-10 rounded bg-navy/10" />
          ))}
        </div>
      ) : failed ? (
        <PanelLoadError
          message={`Couldn't load ${ROUTE_RUNS_TITLE}.`}
          onRetry={() => void refetch()}
          busy={isFetching}
        />
      ) : (
        <div key="runs-loaded" className="-mx-6 -mb-6">
          <Table
            data={data?.data ?? []}
            columns={columns}
            onRowClick={(row) => router.push(`/routes/${row.original.id}`)}
            emptyState={
              <EmptyState
                variant="routes"
                size={56}
                title="No runs scheduled"
                description="Dispatch a route to see its runs here."
              />
            }
          />
        </div>
      )}
    </Card>
  );
}
