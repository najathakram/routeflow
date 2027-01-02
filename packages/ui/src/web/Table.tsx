"use client";

import * as React from "react";
import {
  flexRender,
  getCoreRowModel,
  getExpandedRowModel,
  getSortedRowModel,
  useReactTable,
  type ColumnDef,
  type OnChangeFn,
  type SortingState,
  type Row,
  type TableState,
  type VisibilityState,
} from "@tanstack/react-table";
import { ChevronUp, ChevronDown, ChevronsUpDown } from "lucide-react";
import { cn } from "./utils";
import { ScrollShadow } from "./ScrollShadow";

export interface TableProps<TData> {
  data: TData[];
  columns: ColumnDef<TData, unknown>[];
  onRowClick?: (row: Row<TData>) => void;
  isLoading?: boolean;
  emptyState?: React.ReactNode;
  className?: string;
  // List kit props (SA-1300). All default-off: a caller passing none of them gets the browser sort
  // and every column, exactly as before.
  /** Column ids mapped to false are not rendered. */
  columnVisibility?: VisibilityState;
  onColumnVisibilityChange?: OnChangeFn<VisibilityState>;
  /** Controlled sort state. Without it the table keeps its own. */
  sorting?: SortingState;
  onSortingChange?: OnChangeFn<SortingState>;
  /** The server already sorted the rows: the header still shows and changes the sort, rows keep their order. */
  manualSorting?: boolean;
  /** Extra classes for a body row, merged after the built-in row classes. */
  rowClassName?: (row: Row<TData>) => string | undefined;
  /** Rows inside a row, drawn under it while its id is in `open`. A sort keeps them under it (`row.depth` 1). */
  subRows?: {
    id: (row: TData) => string;
    of: (row: TData) => TData[] | undefined;
    open: Record<string, boolean>;
  };
}

const SKELETON_ROWS = 5;

export function Table<TData>({
  data,
  columns,
  onRowClick,
  isLoading = false,
  emptyState,
  className,
  columnVisibility,
  onColumnVisibilityChange,
  sorting,
  onSortingChange,
  manualSorting = false,
  rowClassName,
  subRows,
}: TableProps<TData>) {
  const [innerSorting, setInnerSorting] = React.useState<SortingState>([]);
  const sortingState = sorting ?? innerSorting;

  const handleSortingChange: OnChangeFn<SortingState> = (updater) => {
    if (sorting === undefined) setInnerSorting(updater);
    onSortingChange?.(updater);
  };

  const state: Partial<TableState> = { sorting: sortingState };
  if (columnVisibility) state.columnVisibility = columnVisibility;
  if (subRows) state.expanded = subRows.open;

  const table = useReactTable({
    data,
    columns,
    state,
    onSortingChange: handleSortingChange,
    ...(onColumnVisibilityChange ? { onColumnVisibilityChange } : {}),
    manualSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    ...(subRows
      ? {
          getRowId: subRows.id,
          getSubRows: subRows.of,
          getExpandedRowModel: getExpandedRowModel(),
          autoResetExpanded: false,
        }
      : {}),
  });

  return (
    <ScrollShadow
      className={cn("w-full rounded-lg border border-surface-border", className)}
      scrollerClassName="overflow-auto"
    >
      <table className="w-full text-sm">
        <thead className="border-b border-surface-border bg-surface-raised">
          {table.getHeaderGroups().map((headerGroup) => (
            <tr key={headerGroup.id}>
              {headerGroup.headers.map((header) => {
                const sorted = header.column.getIsSorted();
                const canSort = header.column.getCanSort();
                return (
                  <th
                    key={header.id}
                    className={cn(
                      "group px-4 py-3 text-left font-medium text-navy/70 whitespace-nowrap",
                      (header.column.columnDef.meta as { className?: string } | undefined)
                        ?.className,
                      canSort && "cursor-pointer select-none hover:text-navy transition-colors",
                    )}
                    onClick={header.column.getToggleSortingHandler()}
                    aria-sort={
                      sorted === "asc"
                        ? "ascending"
                        : sorted === "desc"
                          ? "descending"
                          : canSort
                            ? "none"
                            : undefined
                    }
                  >
                    <span className="inline-flex items-center gap-1">
                      {header.isPlaceholder
                        ? null
                        : flexRender(header.column.columnDef.header, header.getContext())}
                      {canSort && (
                        // The chevron is invisible by default, fades in when the
                        // column header is hovered, and stays visible when the
                        // column is currently the active sort. Keeps the table
                        // header chrome clean until the operator wants it.
                        <span
                          className={cn(
                            "text-navy/70 transition-opacity",
                            sorted ? "opacity-100" : "opacity-0 group-hover:opacity-100",
                          )}
                        >
                          {sorted === "asc" ? (
                            <ChevronUp className="h-3.5 w-3.5" />
                          ) : sorted === "desc" ? (
                            <ChevronDown className="h-3.5 w-3.5" />
                          ) : (
                            <ChevronsUpDown className="h-3.5 w-3.5" />
                          )}
                        </span>
                      )}
                    </span>
                  </th>
                );
              })}
            </tr>
          ))}
        </thead>
        <tbody className="divide-y divide-surface-border bg-white">
          {isLoading ? (
            Array.from({ length: SKELETON_ROWS }).map((_, i) => (
              <tr key={`skeleton-${i}`}>
                {table.getVisibleLeafColumns().map((_, j) => (
                  <td key={j} className="px-4 py-3">
                    <div className="h-4 w-full animate-pulse rounded bg-surface-border" />
                  </td>
                ))}
              </tr>
            ))
          ) : table.getRowModel().rows.length === 0 ? (
            <tr>
              <td
                colSpan={table.getVisibleLeafColumns().length}
                className="px-4 py-12 text-center text-navy/70"
              >
                {emptyState ?? "No data available"}
              </td>
            </tr>
          ) : (
            table.getRowModel().rows.map((row) => (
              <tr
                key={row.id}
                className={cn(
                  "transition-colors",
                  onRowClick && "cursor-pointer hover:bg-surface-raised",
                  rowClassName?.(row),
                )}
                onClick={() => onRowClick?.(row)}
              >
                {row.getVisibleCells().map((cell) => (
                  <td
                    key={cell.id}
                    className={cn(
                      "px-4 py-3 text-navy",
                      (cell.column.columnDef.meta as { className?: string } | undefined)?.className,
                    )}
                  >
                    {flexRender(cell.column.columnDef.cell, cell.getContext())}
                  </td>
                ))}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </ScrollShadow>
  );
}
