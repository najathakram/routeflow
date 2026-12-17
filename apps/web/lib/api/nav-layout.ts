import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { NavLayout } from "@routeflow/types";
import { apiClient } from "../api-client";

/**
 * SA-1209: the business's sidebar layout, read from the same `GET /settings` the rest of the app uses (one shared cache
 * entry, key ["settings"]). `retry: false`, so a failed read leaves `data` undefined and the sidebar stays the default.
 */
export function useNavLayout(opts: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: ["settings"],
    queryFn: () => apiClient.get("/settings").then((r) => r.data),
    staleTime: 60_000,
    retry: false,
    enabled: opts.enabled ?? true,
    select: (s: { navLayout?: NavLayout } | undefined) => s?.navLayout,
  });
}

/**
 * W-1499 S2 / W-1500: the ONE write of the sidebar layout (TENANT_ADMIN), PATCH /settings/nav-layout with the whole
 * layout. On success the saved layout (the server's normalised copy) goes straight into the shared ["settings"] entry,
 * so the sidebar changes at once, then the entry is re-read.
 *
 * R-2560: both screens that use it (Save in SidebarEditor, Undo in UndoLastNavChange) say every failure in their own
 * line, so the app-wide error toast stays off (`localErrorToast`); a screen that uses this hook must do the same.
 */
export function useUpdateNavLayout() {
  const qc = useQueryClient();
  return useMutation({
    meta: { localErrorToast: true },
    // `expected` (W-1501): the menu the caller read; the server answers 409 NAV_LAYOUT_CHANGED if it moved since.
    mutationFn: (layout: NavLayout & { undoOf?: string; expected?: NavLayout }) =>
      apiClient.patch("/settings/nav-layout", layout).then((r) => r.data as NavLayout),
    onSuccess: (saved) => {
      qc.setQueryData(["settings"], (old: Record<string, unknown> | undefined) =>
        old ? { ...old, navLayout: saved } : old,
      );
      void qc.invalidateQueries({ queryKey: ["settings"] });
    },
  });
}

/** IF-7a 7a-2: what "Undo last change" can restore; every field is null when there is nothing to undo. */
export interface PreviousNavLayout {
  previous: NavLayout | null;
  /** The audit row id the undo save names as `undoOf`. */
  undoOf: string | null;
  savedBy: string | null;
  savedAt: string | null;
}
export const NOTHING: PreviousNavLayout = {
  previous: null,
  undoOf: null,
  savedBy: null,
  savedAt: null,
};

/**
 * IF-7a 7a-2: the menu the latest save replaced (TENANT_ADMIN), from the audit trail, for "Undo last change". The server
 * offers it only for the newest save when that save is not itself an undo. Applying it is a normal save through
 * `useUpdateNavLayout` that names `undoOf`; the server checks it again.
 */
export const PREVIOUS_NAV_KEY = ["settings", "nav-layout", "previous"];
export const fetchPreviousNavLayout = () =>
  apiClient
    .get("/settings/nav-layout/previous")
    .then((r) => ({ ...NOTHING, ...(r.data as Partial<PreviousNavLayout> | undefined) }));

export function usePreviousNavLayout() {
  return useQuery({
    queryKey: PREVIOUS_NAV_KEY,
    queryFn: fetchPreviousNavLayout,
    staleTime: 0,
    retry: false,
  });
}
