import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  API_ERROR_CODES,
  type SurfaceLayoutGetResponse,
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

/**
 * PUT /layouts/dashboard/me, one compare-and-set write per Done. Never auto-retried (A3): a 409 goes to the person. The
 * screen words every failure itself, so the app-wide error toast stays off.
 */
export function useSaveDashboardLayout(cacheKey: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { localErrorToast: true },
    retry: false,
    mutationFn: (body: SurfaceLayoutSaveBody) =>
      apiClient.put<SurfaceLayoutRowView>("/layouts/dashboard/me", body).then((r) => r.data),
    onSuccess: (row) => {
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
