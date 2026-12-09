import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  API_ERROR_CODES,
  type SurfaceLayoutGetResponse,
  type SurfaceLayoutRoleResponse,
  type SurfaceLayoutRowView,
  type SurfaceLayoutSaveBody,
} from "@routeflow/types";
import { apiClient } from "../api-client";
import { apiErrorCodeOf } from "./billing";

/** W-1497 PR-C (A15): a per-person cached copy of the last GET. A cache only, never the source: the server answer replaces it. */
export const layoutCacheKey = (tenantId: string, userId: string) =>
  `rf-dash-layout:${tenantId}:${userId}`;

export function readLayoutCache(key: string): SurfaceLayoutGetResponse | undefined {
  try {
    const v = JSON.parse(window.localStorage.getItem(key) ?? "null") as SurfaceLayoutGetResponse;
    return v && v.surface === "DASHBOARD" ? v : undefined;
  } catch {
    return undefined;
  }
}

const KEY = (cacheKey: string) => ["dashboard-layout", cacheKey] as const;

/**
 * GET /layouts/dashboard. `paused` freezes it while a person edits (no refetch under the pointer). A failed read leaves
 * `data` undefined and the page draws the built-in default (retry off, like the sidebar read).
 */
export function useDashboardLayoutQuery(opts: {
  enabled: boolean;
  cacheKey: string;
  paused: boolean;
}) {
  return useQuery({
    queryKey: KEY(opts.cacheKey),
    queryFn: async () => {
      const r = await apiClient.get<SurfaceLayoutGetResponse>("/layouts/dashboard");
      const data = r.data;
      if (data?.surface === "DASHBOARD") {
        try {
          window.localStorage.setItem(opts.cacheKey, JSON.stringify(data));
        } catch {
          /* a full disk only costs the cache */
        }
        return data;
      }
      throw new Error("unreadable layout answer");
    },
    enabled: opts.enabled && !opts.paused,
    placeholderData: () => (opts.enabled ? readLayoutCache(opts.cacheKey) : undefined),
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
}

export const isLayoutConflict = (e: unknown) =>
  apiErrorCodeOf(e) === API_ERROR_CODES.LAYOUT_VERSION_CONFLICT;

/** W-1497 PR-D: a role's saved default and how many people keep their own layout (an admin reads it on choosing "Edit for"). */
export const fetchRoleDefault = (roleScopeId: string) =>
  apiClient
    .get<SurfaceLayoutRoleResponse>(`/layouts/dashboard/roles/${roleScopeId}`)
    .then((r) => r.data);

/**
 * PUT /layouts/dashboard/me (or, with a `roleScopeId` in the variables, the role's default), one compare-and-set write per
 * Done. The target rides with each save, so an Undo goes where its save went. Never auto-retried (A3): a 409 goes to the
 * person. The screen words every failure itself, so the app-wide error toast stays off.
 */
export function useSaveDashboardLayout(cacheKey: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { localErrorToast: true },
    retry: false,
    mutationFn: ({
      roleScopeId,
      ...body
    }: SurfaceLayoutSaveBody & { roleScopeId: string | null }) =>
      apiClient
        .put<SurfaceLayoutRowView>(
          `/layouts/dashboard/${roleScopeId ? `roles/${roleScopeId}` : "me"}`,
          body,
        )
        .then((r) => r.data),
    onSuccess: (row, { roleScopeId }) => {
      // a role default changes what the admin's own page resolves to too: read it again, never patch it
      if (roleScopeId) return void qc.invalidateQueries({ queryKey: KEY(cacheKey) });
      qc.setQueryData<SurfaceLayoutGetResponse | undefined>(KEY(cacheKey), (old) => {
        if (!old) return old;
        const next = { ...old, user: row };
        try {
          window.localStorage.setItem(cacheKey, JSON.stringify(next));
        } catch {
          /* cache only */
        }
        return next;
      });
    },
  });
}
