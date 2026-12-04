import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  API_ERROR_CODES,
  type UpdateFromOrderApply,
  type UpdateFromOrderChoice,
  type UpdateFromOrderDryRunResult,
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

// ─── From a refused order edit (SA amendments 3 and 4) ─────────────────────────────────────────────────────────────

/** The sheet's source when it opens from a refused order edit: the 409's preview, then one dry run per set of choices. */
export interface OrderEditSource {
  initialPreview: UpdateFromOrderPreview;
  dryRun: (choices: LineChoices) => Promise<UpdateFromOrderDryRunResult>;
}

/** The `invoicePreview` a refused staff edit (or a stale confirm) carries, else null (drivers and buyers get none). */
export function invoicePreviewOf(err: unknown): UpdateFromOrderPreview | null {
  const data = (err as { response?: { data?: { invoicePreview?: unknown } } } | null)?.response
    ?.data;
  const p = data?.invoicePreview as UpdateFromOrderPreview | undefined;
  return p && typeof p.invoiceId === "string" ? p : null;
}

/** The refused request's own body (axios keeps it on the error), so a dry run is the same edit; null when unreadable. */
export function refusedRequestBody(err: unknown): Record<string, unknown> | null {
  const raw = (err as { config?: { data?: unknown } } | null)?.config?.data;
  try {
    const body = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!body || typeof body !== "object") return null;
    const { invoiceUpdate: _drop, ...rest } = body as Record<string, unknown>;
    return rest;
  } catch {
    return null;
  }
}

/** The dry run: the same edit plus `invoiceUpdate { dryRun: true }`. Rolls back; writes and emits nothing. */
export async function dryRunOrderEdit(
  orderId: string,
  refusedBody: Record<string, unknown>,
  invoiceId: string,
  choices: LineChoices,
): Promise<UpdateFromOrderDryRunResult> {
  return (
    await apiClient.patch<UpdateFromOrderDryRunResult>(`/orders/${orderId}/items`, {
      ...refusedBody,
      invoiceUpdate: { invoiceId, choices, dryRun: true },
    })
  ).data;
}

/** A dry run waits this long after the last click (amendment 4: at least 400 ms). */
export const DRY_RUN_DEBOUNCE_MS = 400;
const choicesKey = (c: LineChoices) =>
  JSON.stringify(Object.entries(c).sort(([a], [b]) => (a < b ? -1 : 1)));

/**
 * The sheet's preview in an order edit. It starts as the 409's preview (no choices); each new set of choices fires ONE
 * dry run after the debounce, one in flight at a time, the latest choices winning. `settled` is true only when the
 * preview shown was built for exactly the current choices, which is when Confirm may be enabled. A failed dry run is not
 * retried on its own (no loop); `retry` fires it again.
 */
/**
 * The server's own in-step verdict on a preview (C1b's `outOfStep`); undefined when the answer has none.
 * TODO(B1659): read `p.outOfStep` once C1b's type is on master; this untyped read goes in the merge that brings it.
 */
export const outOfStepVerdict = (p: object | null | undefined): boolean | undefined =>
  (p as { outOfStep?: boolean } | null | undefined)?.outOfStep;

/**
 * lens-1207: with nothing to choose and no added line, the 409's own preview is not enough (a legacy shape reads as all
 * MATCH while the save still has work to do), so the first screen is not "settled" until one dry run with no choices
 * answers. A refusal that has rows to choose or items to add keeps pricing its empty choice set from its own preview.
 * An answer that says `outOfStep: false` has nothing to save, so it needs no dry run either.
 */
function needsFirstRun(source: OrderEditSource): boolean {
  const p = source.initialPreview;
  return (
    !p.refusal &&
    outOfStepVerdict(p) !== false &&
    p.rows.every((r) => r.allowed.length === 0 && r.kind !== "WILL_ADD")
  );
}

export function useOrderEditDryRun(
  source: OrderEditSource | undefined,
  choices: LineChoices,
  open: boolean,
) {
  const [fetched, setFetched] = React.useState<{
    from: UpdateFromOrderPreview;
    preview: UpdateFromOrderPreview;
    wouldRefuse: UpdateFromOrderDryRunResult["wouldRefuse"];
    key: string;
  } | null>(null);
  const [failed, setFailed] = React.useState<{
    from: UpdateFromOrderPreview;
    key: string;
    error: unknown;
  } | null>(null);
  const [tick, setTick] = React.useState(0);
  const inFlight = React.useRef(false);
  const key = choicesKey(choices);
  const from = source?.initialPreview;
  const mine = fetched && fetched.from === from ? fetched : null;
  const shown =
    mine ??
    (source
      ? {
          preview: source.initialPreview,
          wouldRefuse: null,
          key: needsFirstRun(source) ? "first" : "[]",
        }
      : null);
  const shownKey = shown?.key;
  const failedHere = failed && failed.from === from ? failed : null;
  const failedKey = failedHere?.key;

  React.useEffect(() => {
    if (!source || !open || shownKey === key || failedKey === key) return;
    const timer = setTimeout(() => {
      if (inFlight.current) return; // the settle below bumps `tick` and this runs again for the latest choices
      inFlight.current = true;
      void source
        .dryRun(choices)
        .then((r) => {
          setFetched({
            from: source.initialPreview,
            preview: r.invoicePreview,
            wouldRefuse: r.wouldRefuse,
            key,
          });
          setFailed(null);
        })
        .catch((e: unknown) => setFailed({ from: source.initialPreview, key, error: e }))
        .finally(() => {
          inFlight.current = false;
          setTick((t) => t + 1);
        });
    }, DRY_RUN_DEBOUNCE_MS);
    return () => clearTimeout(timer);
    // `choices` is read through `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, open, key, shownKey, failedKey, tick]);

  /**
   * A stale confirm's fresh preview, kept for the choices that were sent. Without both totals it cannot be confirmed from,
   * so it is dropped and the choices are priced again.
   */
  const adopt = (preview: UpdateFromOrderPreview | null) => {
    if (!source) return;
    if (preview && preview.newInvoiceTotal != null && preview.orderTotalAfter != null) {
      setFetched({ from: source.initialPreview, preview, wouldRefuse: null, key });
    } else setFetched(null);
    setFailed(null);
  };
  return {
    preview: shown?.preview,
    wouldRefuse: shown?.wouldRefuse ?? null,
    settled: !source || shownKey === key,
    error: failedHere?.error ?? null,
    retry: () => setFailed(null),
    adopt,
  };
}
