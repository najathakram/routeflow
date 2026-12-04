import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  API_ERROR_CODES,
  type UpdateFromOrderApply,
  type UpdateFromOrderChoice,
  type UpdateFromOrderPreview,
  type UpdateFromOrderResult,
} from "@routeflow/types";
import { apiClient } from "../api-client";

/**
 * B1659 PR-C2: "Update from order" on an order-linked DRAFT (decision 2026-12-04; PR-C1 is the API). The preview and the
 * apply run through one server builder and every total comes from the server (tax included); nothing here re-derives money.
 */
export type LineChoices = Record<string, UpdateFromOrderChoice>;

export function useUpdateFromOrderPreview(
  invoiceId: string,
  choices: LineChoices,
  enabled: boolean,
) {
  return useQuery({
    queryKey: ["invoices", invoiceId, "update-from-order", choices],
    queryFn: async () =>
      (
        await apiClient.post<UpdateFromOrderPreview>(
          `/invoices/${invoiceId}/update-from-order/preview`,
          { choices },
        )
      ).data,
    enabled: enabled && !!invoiceId,
    placeholderData: (prev) => prev,
    // A refusal (4xx) is the answer, not a blip: no retries, so the sheet shows its words at once.
    retry: (count, e) => {
      const status = (e as { response?: { status?: number } } | null)?.response?.status;
      return status != null && status < 500 ? false : count < 2;
    },
  });
}

/** The standalone apply (from the invoice page). Never sends the invoice. */
export function useApplyUpdateFromOrder(invoiceId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (body: UpdateFromOrderApply) =>
      (
        await apiClient.post<UpdateFromOrderResult>(
          `/invoices/${invoiceId}/update-from-order`,
          body,
        )
      ).data,
    meta: { localErrorToast: true },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["invoices"] });
      qc.invalidateQueries({ queryKey: ["orders"] });
    },
  });
}

/** units_v1: the rewrite gate refused a draft with unit-aware lines (409 UNIT_AWARE_LINE), on the preview or the apply. */
export function isUnitAwareLine(err: unknown): boolean {
  const res = (err as { response?: { status?: number; data?: { code?: unknown } } } | null)
    ?.response;
  return res?.status === 409 && res.data?.code === API_ERROR_CODES.UNIT_AWARE_LINE;
}

/** The code and body of an "Update from order" 409, else null. */
export function parseUpdateFromOrderError(err: unknown) {
  const res = (err as { response?: { status?: number; data?: Record<string, unknown> } } | null)
    ?.response;
  const code = res?.status === 409 ? res.data?.code : undefined;
  return typeof code === "string" && code.startsWith("UPDATE_FROM_ORDER_")
    ? { code, data: res!.data! }
    : null;
}
