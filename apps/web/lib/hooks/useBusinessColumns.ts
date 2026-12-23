"use client";

import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { BusinessListId, ListColumnsHidden } from "@routeflow/types";
import type { ListKitColumn } from "@/components/list-kit/useListKit";
import { apiClient } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";

type Settings = { listColumns?: ListColumnsHidden } | undefined;

/**
 * W-2855: which columns of one list the BUSINESS shows. Read from the shared `GET /settings` entry; a TENANT_ADMIN
 * changes it (`picker`, null for everyone else) and the whole hidden set is saved. A tick shows at once; saves of one
 * list run one after another, so the last set wins, and a refused save goes back to the stored choice (the app-wide
 * error toast says it). A failed read hides nothing. `columns` is a module-level constant. Display only.
 */
export function useBusinessColumns(list: BusinessListId, columns: readonly ListKitColumn[]) {
  const { user } = useAuth();
  const qc = useQueryClient();
  const settings = useQuery({
    queryKey: ["settings"],
    queryFn: () => apiClient.get("/settings").then((r) => r.data),
    staleTime: 60_000,
    retry: false,
    select: (s: Settings) => s?.listColumns?.[list],
  });
  // The choice being saved, shown until the last save has been answered.
  const [picked, setPicked] = React.useState<string[] | null>(null);
  const latest = React.useRef<string[] | null>(null);
  const mutationKey = ["list-columns", list];
  const { mutate } = useMutation({
    mutationKey,
    scope: { id: `list-columns-${list}` },
    mutationFn: (hidden: string[]) => apiClient.patch("/settings/list-columns", { list, hidden }),
    onSuccess: (_res, hidden) => {
      qc.setQueryData(["settings"], (old: Settings) =>
        old ? { ...old, listColumns: { ...old.listColumns, [list]: hidden } } : old,
      );
    },
    onSettled: () => {
      if (qc.isMutating({ mutationKey }) > 1) return; // a newer save is waiting
      latest.current = null;
      setPicked(null);
      void qc.invalidateQueries({ queryKey: ["settings"] });
    },
  });

  // Only a hideable column can be hidden, whatever is stored.
  const known = (ids: readonly string[]) =>
    ids.filter((id) => columns.some((c) => c.id === id && c.hideable));
  const hidden = known(picked ?? settings.data ?? []);
  const save = (next: string[]) => {
    latest.current = next;
    setPicked(next);
    mutate(next);
  };

  return {
    // Nothing a business may hide shows before its choice has arrived.
    show: (id: string) => !settings.isPending && !hidden.includes(id),
    loading: settings.isPending,
    picker:
      user?.role === "TENANT_ADMIN" && settings.isSuccess
        ? {
            columns,
            hidden,
            onToggle: (id: string) => {
              const now = latest.current ?? hidden;
              save(now.includes(id) ? now.filter((x) => x !== id) : [...now, id]);
            },
            onReset: () => save([]),
          }
        : null,
  };
}
