import { useInfiniteQuery } from "@tanstack/react-query";
import type { AuditArea, AuditEntityType, AuditHistoryPage } from "@routeflow/types";
import { apiClient } from "../api-client";

/**
 * W-1504 R16: one record's History from `GET /audit/history` (PR-7a-2), newest first, paged by the server's opaque
 * cursor. Never retried: a 403 (no FINANCE group) must not loop, and any other error offers its own Retry button.
 * Invalidate `["audit-history", entityType, id]` after a write so its row shows without a reload.
 */
export function auditHistoryKey(entityType: AuditEntityType, entityId: string) {
  return ["audit-history", entityType, entityId] as const;
}

export function useAuditHistory(entityType: AuditEntityType, entityId: string, pageSize?: number) {
  return useInfiniteQuery<AuditHistoryPage>({
    queryKey: pageSize
      ? [...auditHistoryKey(entityType, entityId), pageSize]
      : auditHistoryKey(entityType, entityId),
    queryFn: ({ pageParam }) =>
      apiClient
        .get("/audit/history", {
          params: {
            entityType,
            entityId,
            ...(pageSize ? { limit: pageSize } : {}),
            ...(pageParam ? { cursor: pageParam as string } : {}),
          },
        })
        .then((r) => r.data),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (p) => p.nextCursor ?? undefined,
    enabled: !!entityId,
    retry: false,
  });
}

export type AuditActivityFilters = {
  area?: AuditArea;
  actorId?: string;
  from?: string;
  to?: string;
};

/** W-1504 R13/T38: the admin feed from `GET /audit/activity`. Every filter is a server param and each change is a new
 * query; a loaded page is never filtered here. Never retried (a 403 must not loop). */
export function useAuditActivity(f: AuditActivityFilters, enabled = true) {
  return useInfiniteQuery<AuditHistoryPage>({
    queryKey: ["audit-activity", f] as const,
    queryFn: ({ pageParam }) =>
      apiClient
        .get("/audit/activity", {
          params: { ...f, ...(pageParam ? { cursor: pageParam as string } : {}) },
        })
        .then((r) => r.data),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (p) => p.nextCursor ?? undefined,
    enabled,
    retry: false,
  });
}
