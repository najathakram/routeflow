import * as React from "react";
import Link from "next/link";
import { AlertTriangle, DollarSign, FileMinus, MapPin, ShoppingCart, Truck } from "lucide-react";
import { StatCard, cn } from "@routeflow/ui/web";
import { KPI_TILE, STAT_CARD_MIN_H, StatSkeleton, UNKNOWN_KPI } from "./shared";
import type { DashboardWidgetCtx } from "./ctx";
import { ShippingCards } from "./ShippingCards";

export function StatCardsSlot({ ctx }: { ctx: DashboardWidgetCtx }) {
  const {
    isOperator,
    isDriver,
    isCustomer,
    financeLoading,
    todayRevenue,
    overdueLoading,
    overdueCount,
    ordersLoading,
    activeOrders,
    reserveShipSlots,
    capsLoading,
    shippingAccount,
    routesAccess,
    reserveRoutesSlot,
    runsLoading,
    routesToday,
    driversLoading,
    driversOnRoad,
    lowStockLoading,
    lowStockTotal,
    showRevenueFigure,
    showOverdueFigure,
    showLowStockFigure,
    showOrdersFigure,
  } = ctx;
  return (
    <div
      data-testid="dashboard-stats"
      className="grid grid-cols-2 gap-4 lg:grid-cols-3 xl:grid-cols-6"
    >
      {isOperator &&
        showRevenueFigure &&
        (financeLoading ? (
          <StatSkeleton />
        ) : (
          // Two columns wide on the phone grid, so a money figure is never squeezed into half a card.
          <Link href="/finance" className="col-span-2 block lg:col-span-1">
            <StatCard
              label="Today's revenue"
              value={
                todayRevenue === null ? (
                  UNKNOWN_KPI
                ) : (
                  <span className="whitespace-nowrap tabular-nums">
                    {`$${todayRevenue.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
                  </span>
                )
              }
              icon={<DollarSign className="h-5 w-5 text-success" />}
              className={cn(
                "cursor-pointer transition-shadow hover:shadow-md ring-1 ring-inset ring-success/20",
                KPI_TILE,
                STAT_CARD_MIN_H,
              )}
            />
          </Link>
        ))}
      {((isOperator && showOverdueFigure) || isCustomer) &&
        (overdueLoading ? (
          <StatSkeleton />
        ) : (
          <Link href="/invoices?status=OVERDUE" className="block">
            <StatCard
              label="Overdue invoices"
              value={overdueCount ?? UNKNOWN_KPI}
              icon={
                <FileMinus
                  className={cn("h-5 w-5", (overdueCount ?? 0) > 0 ? "text-danger" : "")}
                />
              }
              className={cn(
                "cursor-pointer transition-shadow hover:shadow-md",
                KPI_TILE,
                STAT_CARD_MIN_H,
                (overdueCount ?? 0) > 0 ? "ring-1 ring-inset ring-danger/20" : "",
              )}
            />
          </Link>
        ))}
      {showOrdersFigure &&
        (ordersLoading ? (
          <StatSkeleton />
        ) : (
          <Link href="/orders" className="block">
            <StatCard
              label="Active orders"
              value={activeOrders ?? UNKNOWN_KPI}
              icon={<ShoppingCart className="h-5 w-5" />}
              className={cn(
                "cursor-pointer transition-shadow hover:shadow-md",
                KPI_TILE,
                STAT_CARD_MIN_H,
              )}
            />
          </Link>
        ))}
      {isOperator && reserveShipSlots && (
        <>
          <StatSkeleton testId="ship-stat-skeleton" />
          <StatSkeleton testId="ship-stat-skeleton" />
          <StatSkeleton testId="ship-stat-skeleton" />
        </>
      )}
      {isOperator && !capsLoading && shippingAccount && <ShippingCards />}
      {(isOperator || isDriver) &&
        (routesAccess || reserveRoutesSlot) &&
        (!routesAccess || runsLoading ? (
          <StatSkeleton />
        ) : (
          <Link href="/routes" className="block">
            <StatCard
              label="Scheduled routes"
              value={routesToday ?? UNKNOWN_KPI}
              icon={<MapPin className="h-5 w-5" />}
              className={cn(
                "cursor-pointer transition-shadow hover:shadow-md",
                KPI_TILE,
                STAT_CARD_MIN_H,
              )}
            />
          </Link>
        ))}
      {isOperator &&
        (routesAccess || reserveRoutesSlot) &&
        (!routesAccess || driversLoading ? (
          <StatSkeleton />
        ) : (
          <Link href="/drivers" className="block">
            <StatCard
              label="Active drivers"
              value={driversOnRoad ?? UNKNOWN_KPI}
              icon={<Truck className={cn("h-5 w-5", (driversOnRoad ?? 0) > 0 && "text-success")} />}
              className={cn(
                "cursor-pointer transition-shadow hover:shadow-md",
                KPI_TILE,
                STAT_CARD_MIN_H,
                (driversOnRoad ?? 0) > 0 ? "ring-1 ring-inset ring-success/20" : "",
              )}
            />
          </Link>
        ))}
      {isOperator &&
        showLowStockFigure &&
        (lowStockLoading ? (
          <StatSkeleton />
        ) : (
          <Link href="/products?lowStock=true" className="block">
            <StatCard
              label="Low stock items"
              value={lowStockTotal ?? UNKNOWN_KPI}
              icon={
                <AlertTriangle
                  className={cn("h-5 w-5", (lowStockTotal ?? 0) > 0 ? "text-warning" : "")}
                />
              }
              className={cn(
                "cursor-pointer transition-shadow hover:shadow-md",
                KPI_TILE,
                STAT_CARD_MIN_H,
                (lowStockTotal ?? 0) > 0 ? "ring-1 ring-inset ring-warning/20" : "",
              )}
            />
          </Link>
        ))}
    </div>
  );
}
