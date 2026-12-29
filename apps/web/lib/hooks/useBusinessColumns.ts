"use client";

import { useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import type { BusinessListId, ListColumnsHidden } from "@routeflow/types";
import type { ListKitColumn } from "@/components/list-kit/useListKit";
import { apiClient } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import { useStaffAccess } from "@/lib/staff-access";

/** W-3531: columns a ready-made access isn't served (money, credit, cost, other price tiers, the private note): never shown to it. */
const NOT_IN_ACCESS = /^(note|toCollect|receivables|credits|averageCost|noCost|priceTier\d|msrp)$/;

type Settings = { listColumns?: ListColumnsHidden } | undefined;

/**
 * W-2855: which columns of one list the BUSINESS shows. Read from the shared `GET /settings` entry; a TENANT_ADMIN
 * changes it (`picker`, null for everyone else) and the whole hidden set is saved. A tick shows at once; saves of one
 * list run one after another, so the last set wins, and a refused save goes back to the stored choice (the app-wide
 * error toast says it). A failed read hides nothing. A CUSTOMER is not asked (GET /settings is staff-only) and sees
 * everything. `columns` is a module-level constant. Display only.
 */
export function useBusinessColumns(list: BusinessListId, columns: readonly ListKitColumn[]) {
  const { user } = useAuth();
  const { limited, mayRecordPayments } = useStaffAccess();
  const off = user?.role === "CUSTOMER"; // a buyer shares the invoices page (W-2863)
  const qc = useQueryClient();
  const settings = useQuery({
    queryKey: ["settings"],
    queryFn: () => apiClient.get("/settings").then((r) => r.data),
    staleTime: 60_000,
    retry: false,
    enabled: !off,
    select: (s: Settings) => s?.listColumns?.[list],
  });
  const mutationKey = ["list-columns", list];
  // The newest set still being saved. It lives in the mutation cache, so it outlasts leaving the page.
  const saving = () =>
    qc.getMutationCache().findAll({ mutationKey, status: "pending" }).at(-1)?.state.variables as
      string[] | undefined;
  const picked = useMutationState({
    filters: { mutationKey, status: "pending" },
    select: (m) => m.state.variables as string[],
  }).at(-1);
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
      void qc.invalidateQueries({ queryKey: ["settings"] });
    },
  });

  // Only a hideable column can be hidden, whatever is stored.
  const known = (ids: readonly string[]) =>
    ids.filter((id) => columns.some((c) => c.id === id && c.hideable));
  const hidden = off ? [] : known(picked ?? settings.data ?? []);
  const closed = (id: string) =>
    limited && (NOT_IN_ACCESS.test(id) || (id === "balance" && !mayRecordPayments));
  const loading = !off && settings.isPending; // a query that is off stays pending

  return {
    // Nothing a business may hide shows before its choice has arrived.
    show: (id: string) => !loading && !hidden.includes(id) && !closed(id),
    loading,
    picker:
      // A later re-read that fails still holds the last good answer.
      user?.role === "TENANT_ADMIN" && (settings.isSuccess || settings.isRefetchError)
        ? {
            columns,
            hidden,
            onToggle: (id: string) => {
              const now = known(saving() ?? hidden);
              mutate(now.includes(id) ? now.filter((x) => x !== id) : [...now, id]);
            },
            onReset: () => mutate([]),
          }
        : null,
  };
}
