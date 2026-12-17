import { useMutation, useQuery } from "@tanstack/react-query";
import type { OperatorPermissionsView, SetOperatorPermissionsBody } from "@routeflow/types";
import { apiClient } from "../api-client";

export const operatorPermissionsKey = (userId: string) => ["operator-permissions", userId] as const;

/** `GET /users/:id/permissions`: one operator's held groups and the lists the dialog draws from. Always fresh. */
export function useOperatorPermissions(userId: string, enabled = true) {
  return useQuery<OperatorPermissionsView>({
    queryKey: operatorPermissionsKey(userId),
    queryFn: () =>
      apiClient.get<OperatorPermissionsView>(`/users/${userId}/permissions`).then((r) => r.data),
    enabled,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
}

/** `PUT /users/:id/permissions`. The dialog renders every failure itself, by `body.code`, so the app-wide toast stays quiet. */
export function useSetOperatorPermissions(userId: string) {
  return useMutation<OperatorPermissionsView, Error, SetOperatorPermissionsBody>({
    mutationFn: (body) =>
      apiClient
        .put<OperatorPermissionsView>(`/users/${userId}/permissions`, body)
        .then((r) => r.data),
    meta: { localErrorToast: true },
  });
}
