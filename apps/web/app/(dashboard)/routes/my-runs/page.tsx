"use client";

import * as React from "react";
import Link from "next/link";
import {
  ChevronRight,
  CheckCircle2,
  Loader2,
  Circle,
  XCircle,
  ScanLine,
  Truck,
} from "lucide-react";
import { PageHeader, Badge, Button, StatCard } from "@routeflow/ui/web";
import { usePageTitle } from "@/lib/page-title-context";
import { useAuth } from "@/lib/auth-context";
import { useDriveMode } from "@/lib/drive-mode";
import {
  useRouteRuns,
  useMyRuns,
  useUpdateRouteRunStatus,
  type RouteRun,
  type RouteRunStop,
} from "@/lib/api/routes";
import { useRoutesAccess, useDeliveryAccess } from "@/lib/api/addons";
import { useTenantAddons } from "@/lib/api/tobacco";
import { fmtCalendarDateWithWeekday } from "@/lib/calendar-date";
import { NO_STOPS, runStopCounts } from "@/lib/run-stop-counts";
import { runActionErrorCopy } from "@/lib/driver-stop-copy";
import { StopSheet } from "./StopSheet";
import { RunSettleFooter } from "./RunSettleFooter";
import { finishRouteBlocker, finishedRunView } from "./run-lifecycle";

/** The line on a run the driver's own completion finished (D-32). A refused stop keeps its Undo; a released skipped stop has none (A-3). */
const FINISHED_RUN_NOTE = "Route finished. To undo a delivered or refused stop, tap it.";

type RunStatus = "IN_PROGRESS" | "COMPLETED" | "CANCELLED" | "SCHEDULED";

function statusBadge(status: RunStatus) {
  if (status === "IN_PROGRESS") return <Badge status="IN_PROGRESS" />;
  if (status === "COMPLETED") return <Badge status="COMPLETED" />;
  if (status === "CANCELLED") return <Badge status="CANCELLED" />;
  return <Badge status="SCHEDULED" />;
}

function todayLocalISO(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function CardShell({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-lg border border-surface-border bg-white shadow-card">
      <header className="border-b border-surface-border px-5 py-3.5">
        <h2 className="text-sm font-semibold text-navy">{title}</h2>
      </header>
      <div className="p-5">{children}</div>
    </section>
  );
}

function RunRow({ run, driveMode }: { run: RouteRun; driveMode: boolean }) {
  const routeName = run.route?.name ?? "Route";
  const { total } = runStopCounts(run);
  // scheduledDate is a UTC-midnight CALENDAR date — render its UTC calendar
  // components directly (fmtCalendarDate's own convention), never the
  // viewer's local timezone, which shows the previous day west of UTC (B91).
  const dateLabel = fmtCalendarDateWithWeekday(run.scheduledDate, "short");
  return (
    <li
      className={
        driveMode
          ? "flex items-center justify-between gap-3 py-4"
          : "flex items-center justify-between gap-3 py-3"
      }
    >
      <div className="min-w-0 flex-1">
        <p
          className={
            driveMode
              ? "truncate text-base font-semibold text-navy"
              : "truncate text-sm font-medium text-navy"
          }
        >
          {routeName}
        </p>
        <p className="mt-0.5 text-xs text-navy/70">
          {dateLabel} · {total ? `${total} stop${total === 1 ? "" : "s"}` : NO_STOPS}
        </p>
      </div>
      {statusBadge(run.status)}
      <Link
        href={`/routes/${run.id}`}
        className={
          driveMode
            ? "inline-flex items-center gap-1 rounded-lg border border-surface-border bg-white px-4 py-2.5 text-sm font-semibold text-navy transition-colors hover:bg-surface-raised"
            : "inline-flex items-center gap-1 rounded-lg border border-surface-border bg-white px-3 py-1.5 text-xs font-medium text-navy transition-colors hover:bg-surface-raised"
        }
      >
        Open
        <ChevronRight className={driveMode ? "h-4 w-4" : "h-3.5 w-3.5"} />
      </Link>
    </li>
  );
}

function RunsList({
  runs,
  isLoading,
  isError,
  emptyText,
  driveMode,
}: {
  runs: RouteRun[];
  isLoading: boolean;
  isError: boolean;
  emptyText: string;
  driveMode?: boolean;
}) {
  if (isLoading) {
    return (
      <div className="space-y-2">
        {[1, 2, 3].map((i) => (
          <div
            key={i}
            className="h-14 animate-pulse rounded-lg border border-surface-border bg-surface-raised"
          />
        ))}
      </div>
    );
  }
  if (isError) {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-danger/30 bg-danger-bg px-4 py-3">
        <span className="text-sm text-danger">Failed to load data. Please try refreshing.</span>
      </div>
    );
  }
  if (runs.length === 0) {
    return <p className="text-sm text-navy/70">{emptyText}</p>;
  }
  return (
    <ul className="divide-y divide-surface-border">
      {runs.map((run) => (
        <RunRow key={run.id} run={run} driveMode={!!driveMode} />
      ))}
    </ul>
  );
}

// ─── Drive-mode field layout helpers ───────────────────────────────────────────

function StopStatusIcon({ status }: { status: RouteRunStop["status"] }) {
  if (status === "COMPLETED") return <CheckCircle2 className="h-6 w-6 shrink-0 text-success" />;
  if (status === "IN_PROGRESS")
    return <Loader2 className="h-6 w-6 shrink-0 animate-spin text-brand-500" />;
  if (status === "SKIPPED") return <XCircle className="h-6 w-6 shrink-0 text-danger" />;
  return <Circle className="h-6 w-6 shrink-0 text-navy/25" />;
}

/** One big-touch-target stop row for the drive-mode hero run card. Reuses the
 *  same stop data the run detail page consumes — no new fetch, no new handler:
 *  just a bigger presentation for the field. Line-item totals aren't part of
 *  the typed `RouteRunStop.orders` shape here (see api/routes.ts), so this
 *  shows order count rather than re-deriving money math outside pricing.ts.
 *  PHASE 1a: tapping the row opens the stop sheet (Navigate/Call/Start/Skip). */
function FieldStopRow({
  stop,
  onOpen,
}: {
  stop: RouteRunStop;
  onOpen?: (stop: RouteRunStop) => void;
}) {
  const orderCount = stop.orders?.length ?? 0;
  const addressLine = stop.customerAddress
    ? `${stop.customerAddress.line1}, ${stop.customerAddress.city}`
    : undefined;
  const isNext = stop.status === "PENDING";
  return (
    <li
      role={onOpen ? "button" : undefined}
      tabIndex={onOpen ? 0 : undefined}
      onClick={onOpen ? () => onOpen(stop) : undefined}
      onKeyDown={
        onOpen
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onOpen(stop);
              }
            }
          : undefined
      }
      className={
        isNext
          ? "flex items-center gap-3 rounded-lg bg-brand-50/60 px-3 py-4"
          : "flex items-center gap-3 px-3 py-4"
      }
    >
      <StopStatusIcon status={stop.status} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-[15px] font-semibold text-navy">
          {stop.customer?.businessName ?? "Stop"}
        </p>
        <p className="truncate text-xs text-navy/70">
          {addressLine ?? (stop.driverNote || `Stop #${stop.stopNumber}`)}
        </p>
      </div>
      {orderCount > 0 && (
        <span className="text-xs text-navy/70">
          {orderCount} order{orderCount === 1 ? "" : "s"}
        </span>
      )}
      {stop.status === "SKIPPED" ? (
        <Badge variant="neutral" label="Skipped" />
      ) : (
        statusBadge(
          stop.status === "COMPLETED"
            ? "COMPLETED"
            : stop.status === "IN_PROGRESS"
              ? "IN_PROGRESS"
              : "SCHEDULED",
        )
      )}
    </li>
  );
}

/** Start route on a scheduled run; Finish route once no stop is left (also a run that has no stops). */
function RunLifecycle({ run, stops }: { run: RouteRun; stops: RouteRunStop[] }) {
  const setStatus = useUpdateRouteRunStatus({ localErrorToast: true });
  const [error, setError] = React.useState<string | null>(null);
  const blocker = finishRouteBlocker(run, stops);
  const canStart = run.status === "SCHEDULED";
  if (!canStart && blocker === null) return null;

  const go = (status: "IN_PROGRESS" | "COMPLETED") => {
    // The server releases the orders of skipped stops off the route when the run ends, so that is what the driver is told.
    const skipped = stops.some((s) => s.status === "SKIPPED");
    if (
      status === "COMPLETED" &&
      !window.confirm(
        skipped
          ? "Finish this route? Orders at skipped stops come off the route."
          : "Finish this route?",
      )
    ) {
      return;
    }
    setError(null);
    setStatus.mutate({ id: run.id, status }, { onError: (e) => setError(runActionErrorCopy(e)) });
  };

  return (
    <div className="px-5 pb-4">
      {canStart && (
        <Button
          variant="primary"
          className="h-14 w-full text-base"
          loading={setStatus.isPending}
          onClick={() => go("IN_PROGRESS")}
        >
          Start route
        </Button>
      )}
      {blocker === "" && (
        <Button
          variant="primary"
          className="h-14 w-full text-base"
          loading={setStatus.isPending}
          onClick={() => go("COMPLETED")}
        >
          Finish route
        </Button>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

/** Field layout hero card for today's active/next run — today's run first, big
 *  targets, matches docs/design-package/project/unified/my-runs.html. Falls back
 *  to the same summary the compact list would show when stop detail isn't part
 *  of the (unchanged) `useRouteRuns` payload for this run. Money totals aren't
 *  re-derived here (pricing.ts owns that) — "Delivered" reflects completed stops
 *  and their order count instead of a re-summed dollar figure. */
function TodayRunHero({
  run,
  onOpenStop,
  canAddOrder,
  finished,
}: {
  run: RouteRun;
  /** The run finished itself under this driver and is held here for Undo (D-32). */
  finished?: boolean;
  onOpenStop?: (stop: RouteRunStop) => void;
  /** B966: false for a pure DRIVER, who cannot reach /orders (RouteGuard bounces them). */
  canAddOrder: boolean;
}) {
  const stops = run.stops ?? [];
  const { total, completed: doneCount } = runStopCounts(run);
  const nextStop = stops.find((s) => s.status === "PENDING" || s.status === "IN_PROGRESS");
  // A run from an earlier day that is still open shows its date, so the driver knows why it leads the page (A-3, finding 7).
  const fromEarlier = !!run.scheduledDate && run.scheduledDate.slice(0, 10) < todayLocalISO();
  const deliveredOrders = stops
    .filter((s) => s.status === "COMPLETED")
    .reduce((sum, s) => sum + (s.orders?.length ?? 0), 0);

  return (
    <section className="rounded-lg border border-surface-border bg-white shadow-card">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-surface-border px-5 py-4">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold text-navy">{run.route?.name ?? "Today's run"}</h2>
          <p className="mt-0.5 text-xs text-navy/70">
            {fromEarlier ? `${fmtCalendarDateWithWeekday(run.scheduledDate, "short")} · ` : ""}
            {run.startedAt
              ? `Started ${new Date(run.startedAt).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`
              : "Not started yet"}
          </p>
        </div>
        {statusBadge(run.status)}
      </header>

      <div className="grid grid-cols-1 gap-3 p-5 sm:grid-cols-3">
        <StatCard
          label="Progress"
          value={total > 0 ? `${doneCount} / ${total}` : NO_STOPS}
          trendLabel={total > 0 ? "stops" : undefined}
        />
        <StatCard label="Next stop" value={nextStop?.customer?.businessName ?? "—"} />
        <StatCard
          label="Stops done"
          value={String(doneCount)}
          trendLabel={deliveredOrders > 0 ? `${deliveredOrders} orders` : undefined}
        />
      </div>

      {finished && <p className="px-5 pb-4 text-sm text-navy/70">{FINISHED_RUN_NOTE}</p>}
      {/* PR-S: once no stop is left, the one primary (Finish route, or Settle your run when cash or checks are
          held) sits above the secondary links and the (all-done) stop list, so it is in thumb reach however many
          stops the run had. The two never show together: both read `driverRunFooter`. */}
      <RunLifecycle run={run} stops={stops} />
      <RunSettleFooter run={{ ...run, stops }} />

      {/* Primary action row — big touch targets, scanner shortcut front and center */}
      <div className="flex flex-wrap gap-3 px-5 pb-5">
        {canAddOrder && (
          <Link
            href="/orders?action=new&builder=1"
            className="inline-flex h-14 flex-1 items-center justify-center gap-2 rounded-lg bg-accent-strong px-5 text-base font-semibold text-white transition-colors hover:bg-accent-deep sm:flex-none sm:min-w-[220px]"
          >
            <ScanLine className="h-5 w-5" />
            Scan to add order
          </Link>
        )}
        <Link
          href={`/routes/${run.id}`}
          className="inline-flex h-14 flex-1 items-center justify-center gap-2 rounded-lg border border-surface-border bg-white px-5 text-base font-semibold text-navy transition-colors hover:bg-surface-raised sm:flex-none sm:min-w-[180px]"
        >
          Open full run
          <ChevronRight className="h-5 w-5" />
        </Link>
      </div>

      {stops.length > 0 && (
        <div className="border-t border-surface-border px-2 pb-2">
          <ul className="divide-y divide-surface-border">
            {stops.map((stop) => (
              <FieldStopRow key={stop.id} stop={stop} onOpen={onOpenStop} />
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

export default function MyRunsPage() {
  const { setTitle } = usePageTitle();
  const { user } = useAuth();
  const { driveMode, setDriveMode } = useDriveMode();
  const [openStop, setOpenStop] = React.useState<{ stop: RouteRunStop; runId: string } | null>(
    null,
  );

  // D-32: a completion that finishes the run takes it out of `my-runs`. The page keeps that run (marked finished, in memory only)
  // until it is back in the list (Undo) or the driver leaves the page. Finish route and a reload do not hold it.
  const [candidate, setCandidate] = React.useState<{
    runId: string;
    stopId: string;
    at: number;
  } | null>(null);
  const [held, setHeld] = React.useState<RouteRun | null>(null);
  const seen = React.useRef(new Map<string, RouteRun>());

  // PHASE 1a: a pure DRIVER-role account gets this view directly (its own
  // GET /route-runs/my-runs, server-scoped to the authenticated driver) —
  // the pre-existing canActAsDriver path (a dual-role operator toggled into
  // driver mode, GET /route-runs?assignedToMe=true) is untouched.
  const baseIsDriver = user?.role === "DRIVER";
  const canActAsDriver = (user as any)?.canActAsDriver === true;
  const canAccessMyRuns = canActAsDriver || baseIsDriver;

  const operatorQuery = useRouteRuns(
    { assignedToMe: true, limit: 100 },
    { refetchInterval: 60_000, enabled: canActAsDriver },
  );
  // #2145: GET /route-runs/my-runs 403s without the routes or delivery add-on, and
  // RouteGuard bounces that driver to /dashboard only once the add-ons read resolves.
  // Hold the loading state until the driver's access is known, and never fire the read
  // without it, so the 403 error can't flash first. Fails open on an add-ons error,
  // the same way RouteGuard does.
  const { isError: addonsFailed } = useTenantAddons();
  const { enabled: routesAccess } = useRoutesAccess();
  const { enabled: deliveryAccess } = useDeliveryAccess();
  const driverRunsOpen = baseIsDriver && (routesAccess || deliveryAccess || addonsFailed);
  const driverQuery = useMyRuns({ refetchInterval: 60_000, enabled: driverRunsOpen });
  const activeQuery = baseIsDriver ? driverQuery : operatorQuery;
  const { data, isError, dataUpdatedAt } = activeQuery;

  React.useEffect(() => {
    const list = data?.data ?? [];
    // Only a list read AFTER the completion can say the run left it because of that completion.
    if (candidate && dataUpdatedAt >= candidate.at) {
      const before = seen.current.get(candidate.runId);
      if (before && !list.some((r) => r.id === candidate.runId)) {
        setHeld(finishedRunView(before, candidate.stopId));
      }
      setCandidate(null);
    }
    if (held && list.some((r) => r.id === held.id)) setHeld(null);
    for (const r of list) seen.current.set(r.id, r);
  }, [data, dataUpdatedAt, candidate, held]);
  const isLoading = activeQuery.isLoading || (baseIsDriver && !driverRunsOpen);

  // A pure driver has no "operator view" to toggle back to — always field layout.
  const fieldLayout = baseIsDriver || driveMode;
  // The sidebar calls the driver's page "Today's route"; the title says the same.
  React.useEffect(() => {
    setTitle(fieldLayout ? "Today's route" : "My Routes");
  }, [setTitle, fieldLayout]);

  const { todayRuns, upcomingRuns, earlierRuns } = React.useMemo(() => {
    const all = data?.data ?? [];
    const today = todayLocalISO();
    const todayList: RouteRun[] = [];
    const upcomingList: RouteRun[] = [];
    const earlierList: RouteRun[] = [];
    for (const run of all) {
      if (!run.scheduledDate) continue;
      const runDate = run.scheduledDate.slice(0, 10);
      if (runDate === today) {
        todayList.push(run);
      } else if (runDate > today) {
        upcomingList.push(run);
      } else if (run.status === "IN_PROGRESS" || run.status === "SCHEDULED") {
        // A-3 (finding 7): an open run from an earlier day stays on the page; an operator's list also carries finished ones, which do not.
        earlierList.push(run);
      }
    }
    earlierList.sort((a, b) =>
      a.scheduledDate.slice(0, 10).localeCompare(b.scheduledDate.slice(0, 10)),
    );
    upcomingList.sort((a, b) =>
      a.scheduledDate.slice(0, 10).localeCompare(b.scheduledDate.slice(0, 10)),
    );
    return {
      todayRuns: todayList,
      upcomingRuns: upcomingList.slice(0, 20),
      earlierRuns: earlierList,
    };
  }, [data?.data]);
  // The next run the driver will really drive. An operator's list (drive mode) also carries cancelled and finished
  // runs, and a cancelled run tomorrow is not "your next route" (review R-138, M1).
  // Not while an earlier run is still open (review R-143): that run sits right below in "Earlier, still open" and is
  // the driver's real next job, so "nothing to deliver, next route is Wednesday" above it would be false.
  const nextRun =
    earlierRuns.length > 0
      ? undefined
      : upcomingRuns.find((r) => r.status === "SCHEDULED" || r.status === "IN_PROGRESS");

  // Today's active/next run gets promoted to the drive-mode hero card — the rest
  // of today's runs (if more than one) still render in the compact list below it.
  // A live run keeps the top of the page (A-3, findings 4 and 7): an open run from an earlier day, then today's in-progress, then
  // today's scheduled run. The run the driver just finished is the hero only when nothing live is left; otherwise it stays as a
  // compact finished card below, with the same sheet and Undo.
  const liveRun =
    earlierRuns.find((r) => r.status === "IN_PROGRESS") ??
    todayRuns.find((r) => r.status === "IN_PROGRESS") ??
    todayRuns.find((r) => r.status === "SCHEDULED");
  const heroRun = liveRun ?? held ?? todayRuns[0];
  const compactHeld = held && heroRun !== held ? held : null;
  const restOfToday = todayRuns.filter((r) => r.id !== heroRun?.id);
  const earlierRest = earlierRuns.filter((r) => r.id !== heroRun?.id);
  // The open stop is read from the LATEST run data by id, so the 60 s refetch updates the sheet (what is left, its status)
  // without closing it; the tapped snapshot is the fallback if the run left the list.
  const openRun = openStop
    ? [...(held ? [held] : []), ...(data?.data ?? [])].find((r) => r.id === openStop.runId)
    : undefined;
  const liveStop = openStop
    ? (openRun?.stops?.find((s) => s.id === openStop.stop.id) ?? openStop.stop)
    : null;

  if (!canAccessMyRuns) {
    return (
      <div className="space-y-6 p-6">
        <PageHeader title="My Routes" subtitle="Runs assigned to you." />
        <section className="rounded-lg border border-surface-border bg-white p-6 shadow-card">
          <p className="text-sm text-navy/70">
            This view is only available to operators who can also act as drivers. Ask your admin to
            enable driver mode on your account.
          </p>
        </section>
      </div>
    );
  }

  // ── Drive mode: field layout — today's run first, big targets, scanner shortcut ──
  if (fieldLayout) {
    return (
      <div className="space-y-5 p-4 sm:p-6">
        <PageHeader
          title="Today's route"
          subtitle="Today's run first — everything else is one tap away."
          action={
            // A pure driver has no operator view to exit back to.
            !baseIsDriver ? (
              <Button variant="secondary" size="md" onClick={() => setDriveMode(false)}>
                <Truck className="h-4 w-4" />
                Exit drive mode
              </Button>
            ) : undefined
          }
        />

        {isLoading ? (
          <div className="h-48 animate-pulse rounded-lg border border-surface-border bg-surface-raised" />
        ) : isError ? (
          <div className="flex items-center gap-2 rounded-lg border border-danger/30 bg-danger-bg px-4 py-3">
            <span className="text-sm text-danger">Failed to load data. Please try refreshing.</span>
          </div>
        ) : heroRun ? (
          <TodayRunHero
            run={heroRun}
            finished={heroRun === held}
            onOpenStop={(stop) => setOpenStop({ stop, runId: heroRun.id })}
            canAddOrder={!baseIsDriver}
          />
        ) : (
          <section className="rounded-lg border border-surface-border bg-white p-6 shadow-card">
            {/* "None today" above an Upcoming card that holds tomorrow's run read as "you have no work": name the next one. */}
            <p className="text-sm text-navy/70">
              {nextRun
                ? `Nothing to deliver today. Your next route is ${fmtCalendarDateWithWeekday(nextRun.scheduledDate, "short")}.`
                : "No runs scheduled for you today."}
            </p>
          </section>
        )}

        {compactHeld && (
          <CardShell title={`Just finished: ${compactHeld.route?.name ?? "route"}`}>
            <p className="pb-2 text-sm text-navy/70">{FINISHED_RUN_NOTE}</p>
            <ul className="divide-y divide-surface-border">
              {(compactHeld.stops ?? []).map((stop) => (
                <FieldStopRow
                  key={stop.id}
                  stop={stop}
                  onOpen={(st) => setOpenStop({ stop: st, runId: compactHeld.id })}
                />
              ))}
            </ul>
          </CardShell>
        )}

        {earlierRest.length > 0 && (
          <CardShell title="Earlier, still open">
            <RunsList
              runs={earlierRest}
              isLoading={false}
              isError={false}
              emptyText="No earlier runs."
              driveMode
            />
          </CardShell>
        )}

        {restOfToday.length > 0 && (
          <CardShell title="Also today">
            <RunsList
              runs={restOfToday}
              isLoading={false}
              isError={false}
              emptyText="No other runs today."
              driveMode
            />
          </CardShell>
        )}

        <CardShell title="Upcoming">
          <RunsList
            runs={upcomingRuns}
            isLoading={isLoading}
            isError={isError}
            emptyText="No upcoming runs assigned to you."
            driveMode
          />
        </CardShell>

        <StopSheet
          stop={liveStop}
          runId={openStop?.runId ?? null}
          runStatus={openRun?.status}
          onClose={() => setOpenStop(null)}
          onCompleted={({ runId, stopId }) => setCandidate({ runId, stopId, at: Date.now() })}
        />
      </div>
    );
  }

  return (
    <div className="space-y-6 p-6">
      <PageHeader title="My Routes" subtitle="Runs assigned to you." />

      {earlierRuns.length > 0 && (
        <CardShell title="Earlier, still open">
          <RunsList runs={earlierRuns} isLoading={false} isError={false} emptyText="" />
        </CardShell>
      )}

      <CardShell title="Today">
        <RunsList
          runs={todayRuns}
          isLoading={isLoading}
          isError={isError}
          emptyText="No runs scheduled for you today."
        />
      </CardShell>

      <CardShell title="Upcoming">
        <RunsList
          runs={upcomingRuns}
          isLoading={isLoading}
          isError={isError}
          emptyText="No upcoming runs assigned to you."
        />
      </CardShell>
    </div>
  );
}
