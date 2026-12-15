import { useMutation, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "../api-client";
import type { PoliciesResponse } from "@routeflow/types";
import { SELECTABLE_PAYMENT_METHODS, resolvePaymentMethods } from "../payment-methods";
import { PAYMENT_METHODS_QUERY_KEY } from "./payment-methods";
import { usePolicies } from "./customer-oversell";

/**
 * W-1474: the business's payment-method list and default, as the tenant policy rows `invoicing.paymentMethods` and
 * `invoicing.defaultPaymentMethod`. Reads the TENANT row out of GET /policies; writes PUT /policies/:key (TENANT_ADMIN,
 * reason required). The rule (Other always on, a switched-off default ignored) is the shared `resolvePaymentMethods`.
 */
export const PAYMENT_METHODS_POLICY_KEY = "invoicing.paymentMethods";
export const DEFAULT_PAYMENT_METHOD_POLICY_KEY = "invoicing.defaultPaymentMethod";
export const PAYMENT_METHODS_REASON = "Changed in Settings";

function tenantValue(res: PoliciesResponse | undefined, key: string): unknown {
  const entry = res?.policies?.find((p) => p.key === key);
  if (!entry) return undefined;
  const row = entry.active.find((r) => r.scopeType === "TENANT");
  return row ? row.value : entry.default;
}

/** Pure: the saved list and default, or null until both policy entries have loaded. */
export function paymentMethodsSetting(res: PoliciesResponse | undefined) {
  const methods = tenantValue(res, PAYMENT_METHODS_POLICY_KEY);
  const dflt = tenantValue(res, DEFAULT_PAYMENT_METHOD_POLICY_KEY);
  if (methods === undefined || dflt === undefined) return null;
  return resolvePaymentMethods({
    paymentMethods: Array.isArray(methods) ? methods.map(String) : null,
    defaultPaymentMethod: typeof dflt === "string" ? dflt : null,
  });
}

export function usePaymentMethodsSetting() {
  const q = usePolicies();
  return { ...q, setting: paymentMethodsSetting(q.data) };
}

const put = (key: string, value: unknown) =>
  apiClient.put(`/policies/${key}`, { scopeType: "TENANT", value, reason: PAYMENT_METHODS_REASON });

export type PaymentMethodsChange = { methods?: string[]; defaultMethod?: string };

/** Writes only the key(s) that changed. A failure of the second write is tagged `partial` (the first one is saved). */
export function useSetPaymentMethodsSetting() {
  const qc = useQueryClient();
  return useMutation<unknown, Error, PaymentMethodsChange>({
    mutationFn: async ({ methods, defaultMethod }) => {
      if (methods) {
        // Selectable order, so the stored list never depends on click order.
        await put(
          PAYMENT_METHODS_POLICY_KEY,
          SELECTABLE_PAYMENT_METHODS.filter((m) => methods.includes(m)),
        );
      }
      if (defaultMethod === undefined) return;
      try {
        await put(DEFAULT_PAYMENT_METHOD_POLICY_KEY, defaultMethod);
      } catch (e) {
        if (methods && e && typeof e === "object") (e as { partial?: boolean }).partial = true;
        throw e;
      }
    },
    // Settled, not success: a half-saved pair must still redraw. Returned, so the card stays locked until the reload lands.
    onSettled: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: ["policies"] }),
        qc.invalidateQueries({ predicate: (q) => q.queryKey.includes(PAYMENT_METHODS_QUERY_KEY) }),
      ]),
  });
}
