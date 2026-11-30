"use client";

import * as React from "react";
import type { OnChangeFn, SortingState, VisibilityState } from "@tanstack/react-table";
import { readListPrefHidden, type ListColumnRule } from "@routeflow/types";
import { useUrlSearch } from "@/lib/hooks/useUrlSearch";
import { useResetPageOnChange, useUrlPage } from "@/lib/hooks/useUrlPage";
import { useUrlSort, type SortDir } from "@/lib/hooks/useUrlSort";

// The one home of list state for a kit list (SA-1300 (a)). Search, page and sort live in the URL
// through the existing hooks, so Back from a row and a reload keep them. Hidden columns go through a
// column store adapter. A screen's own filters stay in the screen and go in the toolbar's slot.

export interface ListKitColumn extends ListColumnRule {
  /** The header text, shown in the Columns picker. */
  label: string;
  /** A key from the endpoint's exported sort allow-list. Without one the column offers no sort (K11). */
  sortKey?: string;
}

export interface ListSort {
  key: string;
  dir: SortDir;
}

/** Where the hidden column ids live. P-61a ships the memory store; P-61c adds the server store. */
export interface ColumnStore {
  /** The stored value as read, in any shape; the kit reads it tolerantly. */
  value: unknown;
  save: (hidden: string[]) => void;
}

export function useMemoryColumnStore(initialHidden: string[] = []): ColumnStore {
  const [hidden, setHidden] = React.useState<string[]>(initialHidden);
  return React.useMemo(() => ({ value: { v: 1, hidden, views: [] }, save: setHidden }), [hidden]);
}

export interface UseListKitOptions {
  /** A module-level constant: its sort keys become the URL's allowed sort values. */
  columns: readonly ListKitColumn[];
  store: ColumnStore;
  /** The endpoint's default order. Its key need not belong to a column (for example newest first). */
  defaultSort: ListSort;
  /** The URL key of the search box (defaults to `search`). */
  searchKey?: string;
}

export function useListKit({ columns, store, defaultSort, searchKey }: UseListKitOptions) {
  const [search, setSearch, debouncedSearch] = useUrlSearch(searchKey);
  const [page, setPage] = useUrlPage();

  const allowed = React.useMemo(() => {
    const keys = columns.map((c) => c.sortKey).filter((k): k is string => !!k);
    return [...new Set([defaultSort.key, ...keys])];
  }, [columns, defaultSort.key]);
  const [sortKey, sortDir, setSort] = useUrlSort(allowed, defaultSort.key, defaultSort.dir);
  const sort = React.useMemo<ListSort>(() => ({ key: sortKey, dir: sortDir }), [sortKey, sortDir]);

  const hidden = React.useMemo(
    () => readListPrefHidden(store.value, columns),
    [store.value, columns],
  );

  const columnVisibility = React.useMemo<VisibilityState>(
    () => Object.fromEntries(hidden.map((id) => [id, false])),
    [hidden],
  );

  const toggleColumn = React.useCallback(
    (id: string) => {
      if (!columns.some((c) => c.id === id && c.hideable)) return;
      store.save(hidden.includes(id) ? hidden.filter((h) => h !== id) : [...hidden, id]);
    },
    [columns, hidden, store],
  );

  const resetColumns = React.useCallback(() => store.save([]), [store]);

  // The table speaks in column ids, the server in sort keys. Only a column with a declared sort key
  // can sort, so a header never shows an order the server will not perform.
  const sorting = React.useMemo<SortingState>(() => {
    const col = columns.find((c) => c.sortKey === sort.key);
    return col ? [{ id: col.id, desc: sort.dir === "desc" }] : [];
  }, [columns, sort]);

  const onSortingChange = React.useCallback<OnChangeFn<SortingState>>(
    (updater) => {
      const next = typeof updater === "function" ? updater(sorting) : updater;
      const first = next[0];
      if (!first) {
        setSort(defaultSort.key, defaultSort.dir);
        return;
      }
      const col = columns.find((c) => c.id === first.id);
      if (!col?.sortKey) return;
      setSort(col.sortKey, first.desc ? "desc" : "asc");
    },
    [columns, defaultSort.key, defaultSort.dir, setSort, sorting],
  );

  // The server sorts the whole list, so a new search or a new order starts again at page 1.
  useResetPageOnChange(setPage, [debouncedSearch, sort.key, sort.dir]);

  return {
    search,
    setSearch,
    debouncedSearch,
    page,
    setPage,
    sort,
    sorting,
    onSortingChange,
    hidden,
    columnVisibility,
    toggleColumn,
    resetColumns,
  };
}

export type ListKit = ReturnType<typeof useListKit>;
