import * as React from "react";
import { Badge, Card, cn } from "@routeflow/ui/web";
import { useDrivers, type Driver } from "@/lib/api/drivers";
import type { DashboardWidgetCtx } from "./ctx";
import { PanelLoadError } from "./shared";
import { DRIVER_LIST_PARAMS, POLL } from "./use-dashboard-queries";

const DRIVER_STATUS_MIN_H = "min-h-[116px]";

/** Driver status list (operator, routes add-on): one page of 20; the exact active count is a key figure. */
export function DriverStatusSlot({ ctx, ready }: { ctx: DashboardWidgetCtx; ready: boolean }) {
  const { routesAccess } = ctx;
  const { data, isLoading, isError, isFetching, errorUpdateCount, refetch } = useDrivers(
    DRIVER_LIST_PARAMS,
    {
      ...POLL,
      enabled: ready && routesAccess,
    },
  );
  const drivers = data?.data ?? [];
  const failed = !data && (isError || errorUpdateCount > 0);
  const waiting = !ready || !routesAccess || (isLoading && !failed);
  return (
    <Card title="Driver status" className={waiting ? DRIVER_STATUS_MIN_H : undefined}>
      {waiting ? (
        <div key="drivers-skeleton" className="-mx-6 -mb-6 animate-pulse px-6 py-4">
          <div className="h-5 w-32 rounded bg-navy/10" />
        </div>
      ) : failed ? (
        <PanelLoadError
          message="Couldn't load driver status."
          onRetry={() => void refetch()}
          busy={isFetching}
        />
      ) : (
        <ul key="drivers-loaded" className="-mx-6 -mb-6 divide-y divide-surface-border">
          {drivers.length === 0 ? (
            <li className="px-6 py-4 text-sm text-navy/70">No drivers found</li>
          ) : (
            drivers.map((driver: Driver) => (
              <li key={driver.id} className="flex items-start gap-3 px-6 py-4">
                <span
                  className={cn(
                    "mt-1.5 h-2 w-2 shrink-0 rounded-full",
                    driver.status === "ACTIVE" ? "bg-success" : "bg-navy/20",
                  )}
                />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-navy">{driver.contactName}</p>
                  <p className="mt-0.5 text-xs text-navy/70">
                    {driver.vehiclePlate ?? driver.user?.username}
                  </p>
                </div>
                <Badge
                  variant={driver.status === "ACTIVE" ? "success" : "neutral"}
                  label={driver.status === "ACTIVE" ? "Active" : "Inactive"}
                />
              </li>
            ))
          )}
        </ul>
      )}
    </Card>
  );
}
