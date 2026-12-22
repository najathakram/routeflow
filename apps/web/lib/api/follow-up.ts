import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  ContactListPage,
  FollowUpAnswerInput,
  FollowUpPage,
} from "@routeflow/types/api/follow-up";
import type { CollectionOutcomeValue, ContactChannelValue } from "@routeflow/types/api/enums";
import { apiClient } from "../api-client";

/** W-1490: the Follow up worklist (read only). Omit `limit` to get the tenant's daily batch. */
export function useFollowUpWorklist(
  params: {
    limit?: number;
    offset?: number;
    promised?: boolean;
    disputed?: boolean;
    snoozed?: boolean;
    collector?: string;
  } = {},
  enabled = true,
) {
  return useQuery<FollowUpPage>({
    queryKey: [
      "collections",
      "follow-up",
      params.limit ?? null,
      params.offset ?? 0,
      params.promised ?? false,
      params.disputed ?? false,
      params.snoozed ?? false,
      params.collector ?? null,
    ],
    enabled,
    queryFn: () => apiClient.get("/collections/follow-up", { params }).then((r) => r.data),
  });
}

const lastContactKey = (customerId: string) => [
  "collections",
  "follow-up",
  "last-contact",
  customerId,
];
/** The one read of GET /collections/contacts; the history and the last-contact helpers share it. */
const fetchContacts = (customerId: string, limit: number, offset?: number) =>
  apiClient
    .get<ContactListPage>("/collections/contacts", {
      params: offset === undefined ? { customerId, limit } : { customerId, limit, offset },
    })
    .then((r) => r.data);
const readLastContact = (customerId: string) =>
  fetchContacts(customerId, 1).then((d) => d.lastContact ?? null);

/** W-1493 PR-4: a customer's latest contact (GET /collections/contacts, FINANCE). Pass `enabled` false without FINANCE: no read at all. */
export function useCustomerLastContact(customerId: string, enabled: boolean) {
  return useQuery({
    queryKey: lastContactKey(customerId),
    enabled,
    staleTime: 0,
    queryFn: () => readLastContact(customerId),
  });
}

/** W-1493 PR-4: read the latest contact NOW (never from cache), so a colleague's call from a minute ago is seen. */
export function useFreshLastContact() {
  const qc = useQueryClient();
  return (customerId: string) =>
    qc.fetchQuery({
      queryKey: lastContactKey(customerId),
      staleTime: 0,
      queryFn: () => readLastContact(customerId),
    });
}

export const HISTORY_PAGE = 25;

/** W-1493 PR-5: a customer's whole contact history, newest first, 25 at a time. Under the follow-up key, so every worklist write refreshes it. */
export function useContactHistory(customerId: string, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: ["collections", "follow-up", "history", customerId],
    enabled,
    initialPageParam: 0,
    queryFn: ({ pageParam }) => fetchContacts(customerId, HISTORY_PAGE, pageParam),
    getNextPageParam: (last, all) => (last.hasMore ? all.length * HISTORY_PAGE : undefined),
  });
}

/** W-1493: log a call, text or visit (POST /collections/contacts, FINANCE). Refreshes the worklist; the screen words a failure itself. */
export function useLogContact() {
  const qc = useQueryClient();
  return useMutation<
    unknown,
    Error,
    {
      customerId: string;
      invoiceId?: string;
      channel: ContactChannelValue;
      outcome?: CollectionOutcomeValue;
      note?: string;
    }
  >({
    mutationFn: (body) => apiClient.post("/collections/contacts", body).then((r) => r.data),
    meta: { localErrorToast: true },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["collections", "follow-up"] }),
  });
}

/** W-1983: record a promise to pay (replaces the live one), or clear it. Both refresh the worklist. */
export function useRecordPromise() {
  const qc = useQueryClient();
  return useMutation<unknown, Error, { invoiceId: string; amount: number; date: string }>({
    mutationFn: (body) => apiClient.post("/collections/promises", body).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["collections", "follow-up"] }),
  });
}

export function useClearPromise() {
  const qc = useQueryClient();
  return useMutation<unknown, Error, string>({
    mutationFn: (invoiceId) =>
      apiClient.delete(`/collections/promises/${invoiceId}`).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["collections", "follow-up"] }),
  });
}

/** W-1984: open a dispute (a flag only) or resolve it. Both refresh the worklist. */
function useDisputeWrite<V>(send: (v: V) => Promise<{ data: unknown }>) {
  const qc = useQueryClient();
  return useMutation<unknown, Error, V>({
    mutationFn: (v) => send(v).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["collections", "follow-up"] }),
  });
}

export const useOpenDispute = () =>
  useDisputeWrite((b: { invoiceId: string; reason: string }) =>
    apiClient.post("/collections/disputes", b),
  );

export const useResolveDispute = () =>
  useDisputeWrite(({ invoiceId, note }: { invoiceId: string; note: string }) =>
    apiClient.post(`/collections/disputes/${invoiceId}/resolve`, { note }),
  );

/** W-2355: Not received / Review later (POST /collections/answers) and Bring back now. Both reload the list, even on a 409; the screen words a failure itself. */
function useAnswerWrite<V, R>(send: (v: V) => Promise<{ data: R }>) {
  const qc = useQueryClient();
  return useMutation<R, Error, V>({
    mutationFn: (v) => send(v).then((r) => r.data),
    meta: { localErrorToast: true },
    onSettled: () => qc.invalidateQueries({ queryKey: ["collections", "follow-up"] }),
  });
}

export const useFollowUpAnswer = () =>
  useAnswerWrite((b: FollowUpAnswerInput) => apiClient.post("/collections/answers", b));

export const useBringBack = () =>
  useAnswerWrite((invoiceId: string) =>
    apiClient.post<{ broughtBack: boolean }>(`/collections/answers/${invoiceId}/bring-back`),
  );

/** W-1985: assign, change or clear (null) a customer's collector. Refreshes the worklist and the invoice list. */
export function useSetCollector() {
  const qc = useQueryClient();
  return useMutation<unknown, Error, { customerId: string; collectorUserId: string | null }>({
    mutationFn: ({ customerId, collectorUserId }) =>
      apiClient
        .put(`/collections/customers/${customerId}/collector`, { collectorUserId })
        .then((r) => r.data),
    // The screen shows its own sentence for a lost race (the picker's onError), not the app-wide toast.
    meta: { localErrorToast: true },
    // Success or error (a 409 means the row is stale): reload both lists.
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ["collections", "follow-up"] });
      void qc.invalidateQueries({ queryKey: ["invoices"] });
    },
  });
}
