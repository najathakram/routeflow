"use client";

import * as React from "react";
import type { ColumnDef, Row } from "@tanstack/react-table";
import { Table } from "@routeflow/ui/web";
import type { ListKit, ListKitColumn } from "./useListKit";

// The shared Table, driven by the kit (SA-1300 (a)): the server sorts (manualSorting), hidden
// columns are not rendered, and a column sorts only when it declares a server sort key (K11).

export interface ListTableProps<TData> {
  data: TData[];
  /** Every column needs an `id` that matches its kit column. */
  columns: ColumnDef<TData, unknown>[];
  kitColumns: readonly ListKitColumn[];
  kit: Pick<ListKit, "sorting" | "onSortingChange" | "columnVisibility">;
  onRowClick?: (row: Row<TData>) => void;
  isLoading?: boolean;
  emptyState?: React.ReactNode;
  className?: string;
}

export function ListTable<TData>({
  data,
  columns,
  kitColumns,
  kit,
  onRowClick,
  isLoading,
  emptyState,
  className,
}: ListTableProps<TData>) {
  const sortable = React.useMemo(
    () => new Set(kitColumns.filter((c) => c.sortKey).map((c) => c.id)),
    [kitColumns],
  );
  const tableColumns = React.useMemo(
    () => columns.map((c) => ({ ...c, enableSorting: !!c.id && sortable.has(c.id) })),
    [columns, sortable],
  );

  return (
    <Table
      data={data}
      columns={tableColumns}
      manualSorting
      sorting={kit.sorting}
      onSortingChange={kit.onSortingChange}
      columnVisibility={kit.columnVisibility}
      onRowClick={onRowClick}
      isLoading={isLoading}
      emptyState={emptyState}
      className={className}
    />
  );
}
