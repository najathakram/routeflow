import * as React from "react";
import Link from "next/link";
import type { ColumnDef } from "@tanstack/react-table";
import { AlertTriangle, ArrowRight } from "lucide-react";
import { Card, EmptyState, Table } from "@routeflow/ui/web";
import { CUSTOMER_NOT_LINKED_COPY, isCustomerNotLinked } from "@/lib/customer-not-linked";
import { fmtDate } from "@/lib/formatting";
import { useOrders, type Order } from "@/lib/api/orders";
import { OrderStatusBadge } from "@/components/OrderStatusBadge";
import type { DashboardWidgetCtx } from "./ctx";
import { POLL } from "./use-dashboard-queries";

// Stable column refs, defined outside the component.
const orderColumns: ColumnDef<Order, unknown>[] = [
  {
    accessorKey: "orderNumber",
    header: "Order #",
    cell: ({ row }) => (
      <span className="font-mono text-xs font-semibold text-navy">
        {row.original.orderNumber ?? row.original.id.slice(0, 8).toUpperCase()}
      </span>
    ),
  },
  {
    id: "customer",
    header: "Customer",
    cell: ({ row }) => (
      <span className="text-navy">{row.original.customer?.businessName ?? "—"}</span>
    ),
  },
  {
    id: "items",
    header: "Items",
    cell: ({ row }) => (
      <span className="text-navy/70">{row.original.lineItems?.length ?? 0} item(s)</span>
    ),
  },
  {
    accessorKey: "total",
    header: "Total",
    cell: ({ row }) => (
      <span className="money text-navy">
        ${Number(row.original.total ?? 0).toLocaleString("en-US", { minimumFractionDigits: 2 })}
      </span>
    ),
  },
  {
    accessorKey: "status",
    header: "Status",
    enableSorting: false,
    cell: ({ row }) => (
      <OrderStatusBadge status={row.original.status} fulfillPath={row.original.fulfillPath} />
    ),
  },
  {
    accessorKey: "createdAt",
    header: "Date",
    enableSorting: false,
    cell: ({ row }) => <span className="text-navy/70">{fmtDate(row.original.createdAt)}</span>,
  },
];

function ErrorBanner({ message }: { message: string }) {
  return (
    <div className="flex items-center gap-2 rounded-lg border border-danger/30 bg-danger-bg px-4 py-3">
      <AlertTriangle className="h-4 w-4 shrink-0 text-danger" />
      <p className="text-sm text-danger">{message}</p>
    </div>
  );
}

/** Recent orders (not for a DRIVER: /orders is OPERATOR+CUSTOMER only, #2254). A CUSTOMER sees its own. */
export function RecentOrdersSlot({ ready }: { ctx: DashboardWidgetCtx; ready: boolean }) {
  const { data, isLoading, isError, error } = useOrders(
    { page: 1, limit: 5 },
    { ...POLL, enabled: ready },
  );
  return (
    <Card>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-navy">Recent orders</h2>
        <Link
          href="/orders"
          className="flex items-center gap-1 text-sm text-brand-500 hover:underline"
        >
          View all orders
          <ArrowRight className="h-3.5 w-3.5" />
        </Link>
      </div>
      {!ready || isLoading ? (
        <div key="recent-skeleton" className="animate-pulse space-y-3">
          {[1, 2, 3, 4, 5].map((i) => (
            <div key={i} className="h-10 rounded bg-navy/10" />
          ))}
        </div>
      ) : isError ? (
        <ErrorBanner
          message={
            isCustomerNotLinked(error) ? CUSTOMER_NOT_LINKED_COPY : "Could not load recent orders."
          }
        />
      ) : (
        <div className="-mx-6 -mb-6">
          <Table
            data={data?.data ?? []}
            columns={orderColumns}
            emptyState={
              <EmptyState
                variant="orders"
                size={56}
                title="No orders yet"
                description="New orders will appear here as they come in."
              />
            }
          />
        </div>
      )}
    </Card>
  );
}
