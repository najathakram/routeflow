"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import {
  LIST_PAGE_SIZE_RULES,
  listPageSizePrefKey,
  parseListPageSize,
  resolveListPageSize,
  type ListPageSize,
  type ListPageSizeScreen,
} from "@routeflow/types";
import { apiClient } from "@/lib/api-client";
import { usePreferences, useSavePreferences } from "@/lib/api/users";

// IF-9b: a list's rows per page. The person's saved choice wins, then the business default
// (GET /settings `listDefaultPageSize`), then 20. A pick in the pager shows at once and is saved as
// the person's choice for that screen. `ready` is false until both reads have answered (or failed),
// so a list does not first ask for 20 rows and then again for the real size.

export interface ListPageSizeState {
  limit: ListPageSize;
  setLimit: (next: number) => void;
  /** The sizes the pager offers. */
  limits: readonly ListPageSize[];
  ready: boolean;
}

export function useListPageSize(screen: ListPageSizeScreen): ListPageSizeState {
  const prefs = usePreferences();
  // The shared ["settings"] entry (see nav-layout.ts); retry off so a failed read falls back at once.
  const tenantDefault = useQuery({
    queryKey: ["settings"],
    queryFn: () => apiClient.get("/settings").then((r) => r.data),
    staleTime: 60_000,
    retry: false,
    select: (s: { listDefaultPageSize?: unknown } | undefined) => s?.listDefaultPageSize ?? null,
  });
  const save = useSavePreferences();
  const key = listPageSizePrefKey(screen);
  const [picked, setPicked] = React.useState<ListPageSize | null>(null);

  const { sizes } = LIST_PAGE_SIZE_RULES[screen];
  const limit = picked ?? resolveListPageSize(prefs.data?.[key], tenantDefault.data, screen);
  const { mutate } = save;
  const setLimit = React.useCallback(
    (next: number) => {
      // Only this screen's own sizes are kept; anything else (a screen-only "Show all" = 0) is ignored here.
      const size = parseListPageSize(next, sizes);
      if (size === null) return;
      setPicked(size);
      mutate({ [key]: String(size) });
    },
    [key, mutate, sizes],
  );

  return {
    limit,
    setLimit,
    limits: sizes,
    ready: picked !== null || (!prefs.isPending && !tenantDefault.isPending),
  };
}
