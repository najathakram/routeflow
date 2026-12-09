import * as React from "react";
import type { ColumnDef } from "@tanstack/react-table";
import type { BadgeStatus } from "@routeflow/ui/web";
import { OrderStatusBadge } from "@/components/OrderStatusBadge";
import { fmtDate } from "@/lib/formatting";

/**
 * The Status and Date columns every order list table shares (the customer's Orders tab, the dashboard's Recent orders),
 * so the two never drift: the tenant-worded status badge, and the created date in the shared date format.
 */
export function orderStatusColumn<
  T extends { status: string; fulfillPath?: string | null },
>(): ColumnDef<T, unknown> {
  return {
    accessorKey: "status",
    header: "Status",
    enableSorting: false,
    cell: ({ row }) => (
      <OrderStatusBadge
        status={row.original.status as BadgeStatus}
        fulfillPath={(row.original.fulfillPath ?? undefined) as string | undefined}
      />
    ),
  };
}

export function orderDateColumn<T extends { createdAt: string }>(): ColumnDef<T, unknown> {
  return {
    accessorKey: "createdAt",
    header: "Date",
    enableSorting: false,
    cell: ({ row }) => <span className="text-navy/70">{fmtDate(row.original.createdAt)}</span>,
  };
}
