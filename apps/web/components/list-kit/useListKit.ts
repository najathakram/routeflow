"use client";

import * as React from "react";
import { usePathname, useRouter } from "next/navigation";
import type { OnChangeFn, SortingState, VisibilityState } from "@tanstack/react-table";
import {
  listPrefKey,
  readListPrefHidden,
  type ListColumnRule,
  type ListScreenId,
} from "@routeflow/types";
import { usePreferences, useSavePreferences } from "@/lib/api/users";
import { useUrlSearch } from "@/lib/hooks/useUrlSearch";
import { useResetPageOnChange, useUrlPage } from "@/lib/hooks/useUrlPage";
import { SORT_PARAM_KEYS, useUrlSort, type SortDir } from "@/lib/hooks/useUrlSort";
import type { UrlParamsWriter } from "@/lib/hooks/useUrlFilters";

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

/**
 * P-61c: the person's hidden columns for one screen, kept on the server under `list.<screenId>`
 * (PATCH /users/me/preferences). Reads the shared preferences query; a save shows at once and is
 * written as the v1 JSON. Nothing stored reads as nothing hidden (the kit's tolerant reader).
 */
export function useServerColumnStore(screenId: ListScreenId): ColumnStore {
  const prefs = usePreferences();
  const { mutate } = useSavePreferences();
  const key = listPrefKey(screenId);
  const [picked, setPicked] = React.useState<string[] | null>(null);
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = React.useRef<string[] | null>(null);
  const write = React.useCallback(
    (hidden: string[]) => {
      mutate({ [key]: JSON.stringify({ v: 1, hidden, views: [] }) }, { onError: () => {} });
    },
    [key, mutate],
  );
  // Leaving the page sends the last choice at once instead of dropping it.
  const flush = React.useRef<() => void>(() => {});
  flush.current = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const hidden = pending.current;
    pending.current = null;
    if (hidden) write(hidden);
  };
  React.useEffect(() => () => flush.current(), []);
  // Shows at once; the write waits 400 ms so a run of toggles is one PATCH. A failed write keeps the
  // local choice for this visit (the next read of the preferences shows what the server holds).
  const save = React.useCallback((hidden: string[]) => {
    setPicked(hidden);
    pending.current = hidden;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => flush.current(), 400);
  }, []);
  const stored = prefs.data?.[key];
  return React.useMemo(
    () => ({ value: picked ? { v: 1, hidden: picked, views: [] } : stored, save }),
    [picked, stored, save],
  );
}

export interface UseListKitOptions {
  /** A module-level constant: its sort keys become the URL's allowed sort values. */
  columns: readonly ListKitColumn[];
  store: ColumnStore;
  /** The endpoint's default order. Its key need not belong to a column (for example newest first). */
  defaultSort: ListSort;
  /** The URL key of the search box (defaults to `search`). */
  searchKey?: string;
  /**
   * A screen with a filter hook passes that hook's `writeParams`, so a sort goes out on the same
   * `router.replace` path as the filters (Next drops a pending replace when a replaceState lands
   * beside it; see useUrlSort). Without it the kit writes with `router.replace` itself.
   */
  write?: UrlParamsWriter;
}

export function useListKit({ columns, store, defaultSort, searchKey, write }: UseListKitOptions) {
  const router = useRouter();
  const pathname = usePathname();
  const [search, setSearch, debouncedSearch] = useUrlSearch(searchKey);
  const [page, setPage] = useUrlPage("page", debouncedSearch);

  const allowed = React.useMemo(() => {
    const keys = columns.map((c) => c.sortKey).filter((k): k is string => !!k);
    return [...new Set([defaultSort.key, ...keys])];
  }, [columns, defaultSort.key]);
  // useUrlSort reads the sort; the kit writes it, because a kit list's server sorts the whole list
  // and a new order must start again at page 1 in the SAME write (R-583: one write per change).
  const [sortKey, sortDir] = useUrlSort(allowed, defaultSort.key, defaultSort.dir);
  const sort = React.useMemo<ListSort>(() => ({ key: sortKey, dir: sortDir }), [sortKey, sortDir]);

  const setSort = React.useCallback(
    (key: string, dir: SortDir) => {
      const isDefault =
        !allowed.includes(key) || (key === defaultSort.key && dir === defaultSort.dir);
      const apply = (params: URLSearchParams) => {
        if (isDefault) {
          for (const k of SORT_PARAM_KEYS) params.delete(k);
        } else {
          params.set("sort", key);
          params.set("dir", dir);
        }
      };
      if (write) {
        // No keepPage: the screen's writer drops `page` in this same write.
        write(apply);
        return;
      }
      const params = new URLSearchParams(window.location.search);
      const before = params.toString();
      apply(params);
      params.delete("page");
      const qs = params.toString();
      if (qs === before) return;
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [allowed, defaultSort.key, defaultSort.dir, write, router, pathname],
  );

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
        // TanStack clears a column after its second direction. When the shown order is the
        // default's own key, "back to the default" would change nothing, so the header could never
        // reverse it (R-583 M1): reverse it instead. Any other column goes back to the default.
        if (sort.key === defaultSort.key) {
          setSort(sort.key, sort.dir === "desc" ? "asc" : "desc");
        } else {
          setSort(defaultSort.key, defaultSort.dir);
        }
        return;
      }
      const col = columns.find((c) => c.id === first.id);
      if (!col?.sortKey) return;
      setSort(col.sortKey, first.desc ? "desc" : "asc");
    },
    [columns, defaultSort.key, defaultSort.dir, setSort, sort, sorting],
  );

  // A new search starts again at page 1. A new order does so in its own write (setSort above).
  useResetPageOnChange(setPage, [debouncedSearch]);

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
