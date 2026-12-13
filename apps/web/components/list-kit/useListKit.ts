"use client";

import * as React from "react";
import { usePathname, useRouter } from "next/navigation";
import type { OnChangeFn, SortingState, VisibilityState } from "@tanstack/react-table";
import {
  LIST_VIEW_DEFAULT_NAME,
  LIST_VIEW_MAX,
  LIST_VIEW_MAX_PARAMS,
  LIST_VIEW_MAX_VALUE,
  LIST_VIEW_NAME_MAX,
  listPrefFits,
  listPrefKey,
  readListPrefHidden,
  readListPrefViews,
  type ListColumnRule,
  type ListScreenId,
  type ListView,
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
  /** Views are kept as given; a caller that omits them stores none. */
  save: (hidden: string[], views?: ListView[]) => void;
  /** True after the server refused a save; the value has gone back to what the server holds. */
  saveError?: boolean;
  clearSaveError?: () => void;
}

export function useMemoryColumnStore(initialHidden: string[] = []): ColumnStore {
  const [hidden, setHidden] = React.useState<string[]>(initialHidden);
  const [views, setViews] = React.useState<ListView[]>([]);
  return React.useMemo(
    () => ({
      value: { v: 1, hidden, views },
      save: (h: string[], v: ListView[] = []) => {
        setHidden(h);
        setViews(v);
      },
    }),
    [hidden, views],
  );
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
  const [picked, setPicked] = React.useState<{ hidden: string[]; views: ListView[] } | null>(null);
  const [failed, setFailed] = React.useState(false);
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = React.useRef<{ hidden: string[]; views: ListView[] } | null>(null);
  const write = React.useCallback(
    (next: { hidden: string[]; views: ListView[] }) => {
      mutate(
        { [key]: JSON.stringify({ v: 1, ...next }) },
        {
          // Back to the last value the server kept; a newer waiting choice is left to its own write.
          onError: () => {
            if (pending.current) return; // the newer write reports its own outcome
            setPicked(null);
            setFailed(true);
          },
        },
      );
    },
    [key, mutate],
  );
  // Leaving the page sends the last choice at once instead of dropping it.
  const flush = React.useRef<() => void>(() => {});
  flush.current = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const next = pending.current;
    pending.current = null;
    if (next) write(next);
  };
  React.useEffect(() => () => flush.current(), []);
  // Shows at once; the write waits 400 ms so a run of toggles is one PATCH. A refused write goes
  // back to the server's value and sets saveError.
  const save = React.useCallback((hidden: string[], views: ListView[] = []) => {
    setFailed(false);
    setPicked({ hidden, views });
    pending.current = { hidden, views };
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => flush.current(), 400);
  }, []);
  const stored = prefs.data?.[key];
  return React.useMemo(
    () => ({
      value: picked ? { v: 1, ...picked } : stored,
      save,
      saveError: failed,
      clearSaveError: () => setFailed(false),
    }),
    [picked, stored, save, failed],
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
  /** The screen's own URL filter params (a module-level constant): what a saved view keeps and restores. */
  paramKeys?: readonly string[];
}

export type SaveViewResult =
  | { ok: true; view: ListView }
  | { ok: false; error: "empty" | "too-long" | "reserved" | "duplicate" | "full" };

export type RestoreViewResult = { ok: true } | { ok: false; error: "duplicate" | "full" };

/** What `restoreView` needs to put a deleted view back where it was (the Undo). */
export interface RemovedView {
  view: ListView;
  index: number;
}

const NO_PARAMS: readonly string[] = [];

export function useListKit({
  columns,
  store,
  defaultSort,
  searchKey,
  write,
  paramKeys = NO_PARAMS,
}: UseListKitOptions) {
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

  // One URL write that also starts again at page 1. The screen's writer drops `page` itself.
  const commit = React.useCallback(
    (mutate: (params: URLSearchParams) => void) => {
      if (write) {
        write(mutate);
        return;
      }
      const params = new URLSearchParams(window.location.search);
      const before = params.toString();
      mutate(params);
      params.delete("page");
      const qs = params.toString();
      if (qs === before) return;
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [write, router, pathname],
  );

  const setSortParams = React.useCallback(
    (params: URLSearchParams, key: string, dir: SortDir) => {
      const isDefault =
        !allowed.includes(key) || (key === defaultSort.key && dir === defaultSort.dir);
      if (isDefault) {
        for (const k of SORT_PARAM_KEYS) params.delete(k);
      } else {
        params.set("sort", key);
        params.set("dir", dir);
      }
    },
    [allowed, defaultSort.key, defaultSort.dir],
  );

  const setSort = React.useCallback(
    (key: string, dir: SortDir) => commit((params) => setSortParams(params, key, dir)),
    [commit, setSortParams],
  );

  const hidden = React.useMemo(
    () => readListPrefHidden(store.value, columns),
    [store.value, columns],
  );

  const columnVisibility = React.useMemo<VisibilityState>(
    () => Object.fromEntries(hidden.map((id) => [id, false])),
    [hidden],
  );

  const views = React.useMemo(
    () =>
      readListPrefViews(store.value, {
        columns,
        sortKeys: allowed,
        paramKeys,
        defaultSort: { key: defaultSort.key, dir: defaultSort.dir },
      }),
    [store.value, columns, allowed, paramKeys, defaultSort.key, defaultSort.dir],
  );
  // Callbacks read the latest values, so an Undo kept in a toast never writes an old list back.
  const latest = React.useRef({ hidden, views });
  latest.current = { hidden, views };

  // The one write path: a value over the stored byte cap is never sent (the server would refuse it),
  // so the kit says "full" and keeps what it shows.
  const [full, setFull] = React.useState(false);
  const persist = React.useCallback(
    (h: string[], v: ListView[]): boolean => {
      const fits = listPrefFits({ v: 1, hidden: h, views: v });
      setFull(!fits);
      if (fits) store.save(h, v);
      return fits;
    },
    [store],
  );
  const saveError: "full" | "failed" | null = full ? "full" : store.saveError ? "failed" : null;
  const clearSaveError = React.useCallback(() => {
    setFull(false);
    store.clearSaveError?.();
  }, [store]);

  const toggleColumn = React.useCallback(
    (id: string) => {
      if (!columns.some((c) => c.id === id && c.hideable)) return;
      const { hidden: h, views: v } = latest.current;
      persist(h.includes(id) ? h.filter((x) => x !== id) : [...h, id], v);
    },
    [columns, persist],
  );

  const resetColumns = React.useCallback(() => void persist([], latest.current.views), [persist]);

  // Saved views (W-1993): hidden columns, sort, search and the screen's own filter params.
  const saveView = React.useCallback(
    (name: string): SaveViewResult => {
      const { hidden: h, views: v } = latest.current;
      const clean = name.trim();
      const lower = clean.toLowerCase();
      const error = !clean
        ? "empty"
        : clean.length > LIST_VIEW_NAME_MAX
          ? "too-long"
          : lower === LIST_VIEW_DEFAULT_NAME.toLowerCase()
            ? "reserved"
            : v.some((x) => x.name.toLowerCase() === lower)
              ? "duplicate"
              : v.length >= LIST_VIEW_MAX
                ? "full"
                : null;
      if (error) return { ok: false, error };
      const query = new URLSearchParams(window.location.search);
      const view: ListView = {
        id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
        name: clean,
        hidden: h,
        sort,
        search: debouncedSearch.slice(0, LIST_VIEW_MAX_VALUE),
        params: Object.fromEntries(
          paramKeys
            .flatMap((k) => {
              const x = query.get(k);
              return x !== null && x.length <= LIST_VIEW_MAX_VALUE ? [[k, x]] : [];
            })
            .slice(0, LIST_VIEW_MAX_PARAMS),
        ),
      };
      return persist(h, [...v, view]) ? { ok: true, view } : { ok: false, error: "full" };
    },
    [sort, debouncedSearch, paramKeys, persist],
  );

  /** A view, or null for the built-in Default (nothing hidden, the default sort, no search, no params). */
  const applyView = React.useCallback(
    (view: ListView | null) => {
      const next = view ?? { hidden: [], sort: defaultSort, search: "", params: {} };
      if (!persist(next.hidden, latest.current.views)) return;
      const searchParam = searchKey ?? "search";
      commit((params) => {
        for (const k of [...paramKeys, searchParam]) params.delete(k);
        for (const [k, x] of Object.entries(next.params)) params.set(k, x);
        if (next.search) params.set(searchParam, next.search);
        setSortParams(params, next.sort.key, next.sort.dir);
      });
    },
    [defaultSort, persist, searchKey, commit, paramKeys, setSortParams],
  );

  const deleteView = React.useCallback(
    (id: string): RemovedView | null => {
      const { hidden: h, views: v } = latest.current;
      const index = v.findIndex((x) => x.id === id);
      if (index < 0) return null;
      return persist(
        h,
        v.filter((x) => x.id !== id),
      )
        ? { view: v[index], index }
        : null;
    },
    [persist],
  );

  const restoreView = React.useCallback(
    ({ view, index }: RemovedView): RestoreViewResult => {
      const { hidden: h, views: v } = latest.current;
      const name = view.name.toLowerCase();
      if (v.some((x) => x.id === view.id || x.name.toLowerCase() === name))
        return { ok: false, error: "duplicate" };
      if (v.length >= LIST_VIEW_MAX) return { ok: false, error: "full" };
      return persist(h, [...v.slice(0, index), view, ...v.slice(index)])
        ? { ok: true }
        : { ok: false, error: "full" };
    },
    [persist],
  );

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
    views,
    saveView,
    applyView,
    deleteView,
    restoreView,
    saveError,
    clearSaveError,
  };
}

export type ListKit = ReturnType<typeof useListKit>;
