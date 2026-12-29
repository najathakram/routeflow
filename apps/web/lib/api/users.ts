import type { PreferencePatch, StaffAccess } from "@routeflow/types";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "../api-client";
import { emailEditRefusalCopy } from "../email-change-copy";

export interface AppUser {
  id: string;
  username: string;
  email: string;
  role: "OPERATOR" | "DRIVER" | "CUSTOMER" | "TENANT_ADMIN";
  status: "ACTIVE" | "INACTIVE" | "SUSPENDED";
  forcePasswordChange: boolean;
  isAdmin?: boolean;
  canActAsDriver?: boolean;
  createdAt: string;
  /** B461: the new login email this user is waiting to confirm, else null. */
  pendingEmail?: string | null;
  /** W-3531: the ready-made access, on the admin's list only. */
  access?: StaffAccess;
  mayChangePrices?: boolean; // W-3599: the switch on it; absent from an older API
}

interface PaginatedResponse<T> {
  data: T[];
  meta: { total: number; page: number; limit: number; totalPages: number };
}

export function useUsers(params?: { search?: string; status?: string }) {
  return useQuery<PaginatedResponse<AppUser>>({
    queryKey: ["users", params],
    queryFn: () => apiClient.get("/users", { params }).then((r) => r.data),
  });
}

/** Every staff account for a picker: `GET /users` has no page-size cap, so one big page, then any remaining pages. */
export function useAllUsers() {
  return useQuery<AppUser[]>({
    queryKey: ["users", "all"],
    queryFn: async () => {
      const get = (page: number) =>
        apiClient
          .get<PaginatedResponse<AppUser>>("/users", { params: { page, limit: 200 } })
          .then((r) => r.data);
      const first = await get(1);
      const rest = await Promise.all(
        Array.from({ length: Math.max(0, first.meta.totalPages - 1) }, (_, i) => get(i + 2)),
      );
      return [first, ...rest].flatMap((p) => p.data);
    },
  });
}

export function useCreateOperator() {
  const qc = useQueryClient();
  return useMutation<
    { user: AppUser; tempPassword: string },
    Error,
    { name: string } & Pick<AppUser, "email" | "username" | "access" | "mayChangePrices">
  >({
    mutationFn: ({ name: _name, ...dto }) =>
      apiClient.post("/users/operator", dto).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["users"] }),
  });
}

export function useUpdateUser() {
  const qc = useQueryClient();
  return useMutation<
    AppUser,
    Error,
    { id: string; email?: string; username?: string; role?: string }
  >({
    mutationFn: ({ id, ...data }) => apiClient.patch(`/users/${id}`, data).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["users"] }),
    // B461: the edit sheet toasts the taken-address refusal itself, so the app-wide handler stays quiet for it.
    meta: { localErrorToast: (e: unknown) => emailEditRefusalCopy(e) !== null },
  });
}

export function useResetUserPassword() {
  return useMutation<{ tempPassword: string; emailSkippedReason?: string }, Error, string>({
    mutationFn: (id) => apiClient.post(`/users/${id}/reset-password`).then((r) => r.data),
  });
}

export function useChangeUserStatus() {
  const qc = useQueryClient();
  return useMutation<AppUser, Error, { id: string; status: "ACTIVE" | "INACTIVE" | "SUSPENDED" }>({
    mutationFn: ({ id, status }) =>
      apiClient.patch(`/users/${id}/status`, { status }).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["users"] }),
  });
}

// ─── User Preferences (smart defaults / ML adaptive UX) ──────────────────────

export function usePreferences() {
  return useQuery<Record<string, string>>({
    queryKey: ["user-preferences"],
    queryFn: () => apiClient.get("/users/me/preferences").then((r) => r.data),
    staleTime: 5 * 60 * 1000, // 5 minutes
  });
}

export function useSavePreferences() {
  const qc = useQueryClient();
  return useMutation<Record<string, string>, Error, PreferencePatch>({
    mutationFn: (prefs) => apiClient.patch("/users/me/preferences", prefs).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["user-preferences"] }),
  });
}

export function useToggleDriverPermit() {
  const qc = useQueryClient();
  return useMutation<AppUser, Error, string>({
    mutationFn: (userId) => apiClient.patch(`/users/${userId}/driver-permit`).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["users", "me"] }),
  });
}
