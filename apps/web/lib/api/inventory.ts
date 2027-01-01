import { keepPreviousData, useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import type { LocalErrorToastOption } from "@/lib/local-error-toast";
import { costAskOf, putBackNowOf } from "@/lib/cost-entry";
import * as React from "react";
import { apiClient } from "../api-client";
import { isKeyOutcome, postWithKey, useFormKeys, useSayLost } from "../create-key";
import { singleFlight } from "./single-flight";
import { createAttemptKeyHolder, mintSaleKey } from "@routeflow/types/sale-attempt";
import { outcomeUnknown } from "../credit-note-error-copy";
import { auditHistoryKey } from "./audit";
import { invalidateSupplierLists } from "./suppliers";
import { useDebounce } from "@/lib/hooks/useDebounce";
import type {
  CostUnitFields,
  InventoryValuation,
  ChargeRow,
  ProductCountRequest,
  ProductCountResult,
  PurchaseOrderChargeBasisValue,
  PurchaseOrderLineNoteInput,
  PurchaseOrderPdfResponse,
  RecomputeCostsResult,
  SendPurchaseOrderRequest,
  StockPositionItem,
  StockPositionResponse,
} from "@routeflow/types";
export type { InventoryValuation, RecomputeCostsResult } from "@routeflow/types";

// ─── Stock overview ───────────────────────────────────────────────────────────

export function useStockOverview() {
  return useQuery({
    queryKey: ["inventory", "overview"],
    queryFn: () => apiClient.get("/inventory/overview").then((r) => r.data),
  });
}

// ─── Movements ────────────────────────────────────────────────────────────────

export function useStockMovements(params?: {
  productId?: string;
  type?: string;
  reference?: string;
  from?: string;
  to?: string;
  page?: number;
  limit?: number;
}) {
  return useQuery({
    queryKey: ["inventory", "movements", params],
    queryFn: () => apiClient.get("/inventory/movements", { params }).then((r) => r.data),
  });
}

/**
 * Payload for `POST /inventory/movements/purchase` (InventoryService.recordPurchase).
 * `quantity` is base units (pieces) — omit it and send `boxes`/`pieces` instead
 * for a boxed product; the server resolves the received piece total from the
 * split and ignores a bare `quantity` when either is present. `unitCost` is
 * quoted per SELLING UNIT: a box when `boxes`/`pieces` is sent, a piece
 * otherwise — the server converts to per-piece before AVCO math.
 */
export interface RecordPurchaseInput {
  productId: string;
  supplierId?: string;
  quantity?: number;
  boxes?: number;
  pieces?: number;
  unitCost: number;
  reference?: string;
  notes?: string;
  effectiveDate?: string;
}

// W-3289, W-3412: one key per open window, sent with every press; the server adds the contents, so a changed entry still
// saves. Only the "again" button gives an entry a key of its own, kept while the window is open.
function useWindowKey() {
  const [own] = React.useState(() => ({ key: mintSaleKey(), again: new Map<string, string>() }));
  return {
    header: (entry: unknown) => ({
      headers: { "Idempotency-Key": own.again.get(JSON.stringify(entry)) ?? own.key },
    }),
    again: (entry: unknown, key: string) => void own.again.set(JSON.stringify(entry), key),
  };
}

export function useRecordPurchase() {
  const qc = useQueryClient();
  const { header, again } = useWindowKey();
  const mutation = useMutation({
    meta: { localErrorToast: outcomeUnknown }, // the window says this one itself
    mutationFn: (data: RecordPurchaseInput) =>
      apiClient.post("/inventory/movements/purchase", data, header(data)).then((r) => r.data),
    // after a lost answer too: the window then asks to check the stock
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ["inventory"] });
      qc.invalidateQueries({ queryKey: ["products"] });
    },
  });
  return { ...mutation, again };
}

export function useRecordAdjustment() {
  const qc = useQueryClient();
  // B1379: a double press of Save is ONE adjustment (see singleFlight). One guard per mounted form.
  // B1415 M1b: and a retry of an adjustment that may have landed is ONE adjustment too: the server replays the
  // `Idempotency-Key` (kept while the body is unchanged or an outcome is unknown, dropped on success). The key rides in
  // singleFlight's argument, so two presses carry identical arguments and still collapse. One holder per mounted form.
  const [attempt] = React.useState(() => ({
    keys: createAttemptKeyHolder(),
    post: singleFlight(({ data, key }: { data: Record<string, unknown>; key: string }) =>
      apiClient
        .post("/inventory/movements/adjustment", data, { headers: { "Idempotency-Key": key } })
        .then((r) => r.data),
    ),
  }));
  return useMutation({
    mutationFn: async (data: Record<string, unknown>) => {
      const key = attempt.keys.keyFor(JSON.stringify(data));
      try {
        const out = await attempt.post({ data, key });
        attempt.keys.settle(key, { ok: true });
        return out;
      } catch (error) {
        // a reused key's 409 (the first call landed) is worded by the app-wide toast's genericToastCopy, by code
        attempt.keys.settle(key, { ok: false, error });
        throw error;
      }
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["inventory"] });
      qc.invalidateQueries({ queryKey: ["products"] });
    },
  });
}

/**
 * SA-828 (row 657): set the stock to a count, or adjust it by a delta, in one of the product's units.
 * The modal renders the refusal itself (`localErrorToast`), so the app-wide toast stays quiet.
 */
export function useProductCount(productId: string) {
  const qc = useQueryClient();
  const { header, again } = useWindowKey();
  const mutation = useMutation({
    meta: { localErrorToast: true },
    mutationFn: (body: ProductCountRequest) =>
      apiClient
        .post<ProductCountResult>(`/inventory/products/${productId}/count`, body, header(body))
        .then((r) => r.data),
    // after a lost answer too: the window then asks to check the stock
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ["inventory"] });
      qc.invalidateQueries({ queryKey: ["products"] });
    },
  });
  return { ...mutation, again };
}

// ─── Cost basis & valuation ───────────────────────────────────────────────────

export function useInventoryValuation() {
  return useQuery<InventoryValuation>({
    queryKey: ["inventory", "valuation"],
    queryFn: () => apiClient.get("/inventory/valuation").then((r) => r.data),
  });
}

/** W-3298: the window itself shows a cost question, and says which costs a lost reply leaves unconfirmed. */
const saidByTheCostWindow = (err: unknown) =>
  costAskOf(err) !== null || putBackNowOf(err) !== null || outcomeUnknown(err);

export function useSetCostBasis() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      productId,
      ...data
    }: {
      productId: string;
      notes?: string;
      applyToLots?: boolean;
    } & ({ unitCost: number } | { putBackOf: string; shownCost: number }) &
      CostUnitFields) =>
      apiClient.patch(`/inventory/products/${productId}/cost-basis`, data).then((r) => r.data),
    meta: { localErrorToast: saidByTheCostWindow },
    onSettled: (_saved, _err, { productId }) => {
      qc.invalidateQueries({ queryKey: ["inventory"] });
      qc.invalidateQueries({ queryKey: ["products"] });
      qc.invalidateQueries({ queryKey: auditHistoryKey("Product", productId) });
    },
  });
}

export function useBulkSetCostBasis() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: {
      items: ({ productId: string; unitCost: number } & CostUnitFields)[];
      notes?: string;
      applyToLots?: boolean;
    }) => apiClient.post("/inventory/cost-basis/bulk", data).then((r) => r.data),
    meta: { localErrorToast: saidByTheCostWindow },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ["inventory"] });
      qc.invalidateQueries({ queryKey: ["products"] });
    },
  });
}

export function useRecomputeCosts() {
  const qc = useQueryClient();
  return useMutation<RecomputeCostsResult, unknown, { productIds?: string[]; dryRun?: boolean }>({
    mutationFn: (data) => apiClient.post("/inventory/recompute-costs", data).then((r) => r.data),
    onSuccess: (_result, variables) => {
      if (!variables.dryRun) {
        qc.invalidateQueries({ queryKey: ["inventory"] });
        qc.invalidateQueries({ queryKey: ["products"] });
      }
    },
  });
}

// ─── Suppliers ────────────────────────────────────────────────────────────────

export function useSuppliers() {
  return useQuery({
    queryKey: ["inventory", "suppliers"],
    queryFn: () => apiClient.get("/inventory/suppliers").then((r) => r.data),
  });
}

export function useCreateSupplier() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: Record<string, unknown>) =>
      apiClient.post("/inventory/suppliers", data).then((r) => r.data),
    onSuccess: () => invalidateSupplierLists(qc),
  });
}

export function useUpdateSupplier() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...data }: { id: string; [k: string]: unknown }) =>
      apiClient.patch(`/inventory/suppliers/${id}`, data).then((r) => r.data),
    onSuccess: () => invalidateSupplierLists(qc),
  });
}

// ─── Purchase Orders ──────────────────────────────────────────────────────────

export function usePurchaseOrders(
  params?: {
    status?: string;
    supplierId?: string;
    from?: string;
    to?: string;
    page?: number;
    limit?: number;
  },
  opts?: { keepPrevious?: boolean },
) {
  return useQuery({
    queryKey: ["inventory", "purchase-orders", params],
    queryFn: () => apiClient.get("/inventory/purchase-orders", { params }).then((r) => r.data),
    // a pager keeps the previous page on screen while the next one loads
    ...(opts?.keepPrevious ? { placeholderData: keepPreviousData } : {}),
  });
}

export function usePurchaseOrder(id: string | null) {
  return useQuery({
    queryKey: ["inventory", "purchase-orders", id],
    queryFn: () => apiClient.get(`/inventory/purchase-orders/${id}`).then((r) => r.data),
    enabled: !!id,
  });
}

/** W-1482 E1: add an expected (ESTIMATE) charge to a PO. The Idempotency-Key makes a retried add apply once. */
export function useAddPoCharge() {
  const qc = useQueryClient();
  return useMutation({
    // Fixed copy is the caller's; the app-wide handler must not add a second toast.
    meta: { localErrorToast: true },
    mutationFn: ({
      id,
      idempotencyKey,
      ...body
    }: {
      id: string;
      amount: number;
      taxAmount?: number;
      basis?: PurchaseOrderChargeBasisValue;
      label?: string;
      /** W-1483 B1: with a bill the charge is an ACTUAL one; MANUAL carries `lines`. */
      vendorBillId?: string;
      lines?: { purchaseOrderItemId: string; amount: number }[];
      idempotencyKey: string;
    }): Promise<ChargeRow> =>
      apiClient
        .post(`/inventory/purchase-orders/${id}/charges`, body, {
          headers: { "Idempotency-Key": idempotencyKey },
        })
        .then((r) => r.data),
    // Settled, not only success: a committed add whose reply was lost must still show in the list.
    onSettled: (_d, _e, v) => {
      void qc.invalidateQueries({ queryKey: ["vendor-bills"] }); // W-1483 B1: a used bill leaves the picker
      return qc.invalidateQueries({ queryKey: ["inventory", "purchase-orders", v.id] });
    },
  });
}

/**
 * W-1483 B2: post (put a bill-backed charge into stock cost) or void a PO charge. Post is open to operators and the
 * server is idempotent (a second post returns the first result); Void is admin-only and takes an unposted charge out
 * without a reversal. The callers show the refusal words.
 */
export function usePoChargeAction(action: "post" | "void") {
  const qc = useQueryClient();
  return useMutation({
    // Fixed copy is the caller's; the app-wide handler must not add a second toast.
    meta: { localErrorToast: true },
    mutationFn: ({ id, chargeId }: { id: string; chargeId: string }): Promise<ChargeRow> =>
      apiClient
        .post(`/inventory/purchase-orders/${id}/charges/${chargeId}/${action}`)
        .then((r) => r.data),
    // Settled, not only success: an action that committed but lost its reply must still show in the list.
    onSettled: (_d, _e, v) =>
      qc.invalidateQueries({ queryKey: ["inventory", "purchase-orders", v.id] }),
  });
}

/** W-1482 E1: void a charge (admin-only route). */
export const useVoidPoCharge = () => usePoChargeAction("void");

/**
 * A PO line for `POST /inventory/purchase-orders`. `qty` is always a base-unit
 * (piece) total and `unitCost` always per PIECE — for a boxed product the
 * caller (CreatePOModal's `resolvePOLine`) converts the operator's
 * Boxes+Pieces and Cost-per-Box entry down to this shape before sending, so
 * `qty * unitCost` here matches what `qtyReceived`/`item.unitCost` mean later
 * at receive time (no server-side box conversion exists for PO creation).
 */
export interface PurchaseOrderItemInput {
  productId: string;
  /** Per-piece line: pieces and a per-piece cost. */
  qty?: number;
  unitCost?: number;
  /**
   * Per-case line (a boxed product): the ENTERED figures. The server computes the quantity, the per-piece
   * cost and the exact total (roundMoney(caseCost x (cases + loosePieces / packSize))) and ignores any client
   * total or per-piece figure; `packSize` is stored as the denomination.
   */
  packSize?: number;
  caseCost?: number;
  cases?: number;
  loosePieces?: number;
}

export interface CreatePurchaseOrderInput {
  supplierId?: string;
  items: PurchaseOrderItemInput[];
  expectedDate?: string;
  notes?: string;
}

/**
 * W-1478: where each product stands (on hand, reserved, available, incoming, in drafts) for the purchase-order
 * screens. ONE request for all lines: sorted unique ids, debounced 400 ms so picking three products fast reads
 * once. `excludePoId` leaves out the order being edited.
 */
export function useStockPositions(productIds: string[], opts?: { excludePoId?: string }) {
  const wanted = React.useMemo(
    () => Array.from(new Set(productIds.filter(Boolean))).sort(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [productIds.join(",")],
  );
  const ids = useDebounce(wanted, 400);
  const excludePoId = opts?.excludePoId;
  const query = useQuery({
    queryKey: ["inventory", "stock-position", ids.join(","), excludePoId ?? ""],
    queryFn: () =>
      apiClient
        .get<StockPositionResponse>("/inventory/stock-position", {
          params: { productIds: ids.join(","), excludePoId },
        })
        .then((r) => r.data),
    enabled: ids.length > 0,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
  const byId = React.useMemo(
    () =>
      new Map<string, StockPositionItem>((query.data?.items ?? []).map((i) => [i.productId, i])),
    [query.data],
  );
  // A line picked inside the debounce window has no read yet: it counts as loading, not as idle.
  const settling = wanted.join(",") !== ids.join(",");
  return {
    /** productId -> where it stands; empty until the first read lands. */
    data: byId,
    /** false when the open-order window was full: reserved and on hand are floors. */
    reservedComplete: query.data?.reservedComplete ?? true,
    isLoading: settling || query.isFetching,
    isError: query.isError,
    refetch: query.refetch,
  };
}

export function useCreatePurchaseOrder() {
  const qc = useQueryClient();
  const keys = useFormKeys("po");
  return useMutation({
    meta: { localErrorToast: isKeyOutcome },
    mutationFn: (data: CreatePurchaseOrderInput) =>
      postWithKey<{ replayed?: boolean }>(
        "/inventory/purchase-orders",
        data,
        keys(data.supplierId ?? ""),
      ),
    onError: useSayLost("Failed to create purchase order.", "Create PO", true),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["inventory", "purchase-orders"] });
      qc.invalidateQueries({ queryKey: ["inventory", "stock-position"] });
    },
  });
}

/**
 * W-1477 S3b: `{ id }` only marks the PO sent (the API's bodyless path, unchanged); `{ id, email: true, to }` emails it
 * to the supplier with the PDF attached and marks it sent only when the email is delivered (the reply carries `sentTo`).
 */
export type SendPurchaseOrderInput = { id: string } & SendPurchaseOrderRequest;

export function useSendPurchaseOrder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...body }: SendPurchaseOrderInput) =>
      apiClient
        .post(`/inventory/purchase-orders/${id}/send`, body.email ? body : undefined)
        .then((r) => r.data as { id: string; status: string; sentTo?: string }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["inventory", "purchase-orders"] });
      qc.invalidateQueries({ queryKey: ["inventory", "stock-position"] });
    },
  });
}

/** W-1477 S3b: the PO's PDF (any status) as a signed URL that opens without a sign-in. */
export function usePurchaseOrderPdf() {
  return useMutation({
    mutationFn: (id: string) =>
      apiClient
        .get<PurchaseOrderPdfResponse>(`/inventory/purchase-orders/${id}/pdf`)
        .then((r) => r.data.url),
  });
}

/**
 * `receivedQty` is always a base-unit (piece) total. For a boxed line the
 * receive page (purchase-orders/[id]/receive) converts the operator's Boxes+Pieces entry to this
 * total client-side; the API also accepts `boxes`/`pieces` and resolves the
 * same total server-side. Either way the cost basis is untouched — the PO
 * item's `unitCost` is per piece from creation (CreatePurchaseOrderInput) and
 * the receive shape never re-scales it.
 *
 * More than the line's outstanding quantity (`qtyOrdered - qtyReceived`) is
 * booked only with `receivedBefore`; without it the API refuses rather than silently
 * clamping it down. A line of a boxed product that stored no pack and names no
 * unit is refused either way: it may count boxes, at a price per box.
 */
export interface ReceivePurchaseOrderItemInput {
  id: string;
  receivedQty: number;
  /** W-1482: pieces that arrived broken (never stock); the server refuses more than `receivedQty`. */
  damagedQty?: number;
  /** W-3632: what the page showed as received; set on a line above its order, refused when it changed since. */
  receivedBefore?: number;
}

export function useReceivePurchaseOrder() {
  const qc = useQueryClient();
  return useMutation({
    // CQ-29: React Query's default ("online") PAUSES a mutation while the browser is offline, so `mutateAsync` never settles
    // and the receive page spins with no lock and no Retry. It must try the request and see the network failure, so the page
    // can lock and offer Retry; the receipt's Idempotency-Key makes any retry safe.
    networkMode: "always",
    // The receive page owns its error copy (one fixed toast); the app-wide handler must not add a second.
    meta: { localErrorToast: true },
    mutationFn: ({
      id,
      items,
      notes,
      vendorReference,
      idempotencyKey,
    }: {
      id: string;
      items: ReceivePurchaseOrderItemInput[];
      notes?: string;
      /** The supplier's own reference for this delivery (stored on the receipt). */
      vendorReference?: string;
      /** One per receive page open: a retried post applies once. */
      idempotencyKey?: string;
    }) =>
      apiClient
        .post(
          `/inventory/purchase-orders/${id}/receive`,
          {
            items,
            ...(notes ? { notes } : {}),
            ...(vendorReference ? { vendorReference } : {}),
          },
          idempotencyKey ? { headers: { "Idempotency-Key": idempotencyKey } } : undefined,
        )
        .then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["inventory", "purchase-orders"] });
      qc.invalidateQueries({ queryKey: ["vendor-bills", "po-reconciliation"] });
      qc.invalidateQueries({ queryKey: ["inventory", "stock-position"] });
      qc.invalidateQueries({ queryKey: ["inventory"] });
      // The PO page's On hand reads the products cache (useProductsByIds), which a receipt just changed.
      qc.invalidateQueries({ queryKey: ["products"] });
    },
  });
}

/**
 * One line of `PATCH /inventory/purchase-orders/:id`. Like a create line, `qtyOrdered`
 * is base-unit (piece) and `unitCost` per PIECE. `id` keeps an existing line (a line
 * missing from the array is REMOVED — `items` is a full replacement); no `id` = new.
 */
export interface UpdatePurchaseOrderItemInput {
  id?: string;
  productId: string;
  /** Per-piece line. */
  qtyOrdered?: number;
  unitCost?: number;
  /** Per-case line (see PurchaseOrderItemInput): packSize + caseCost + cases (+ loosePieces). */
  caseCost?: number;
  cases?: number;
  loosePieces?: number;
  /** W-3632: a cost was typed on the line; without it a line that stored no pack still stores none. */
  packStated?: boolean;
  sku?: string | null;
  packSize?: number | null;
}

export interface UpdatePurchaseOrderInput {
  supplierId?: string;
  expectedDate?: string | null;
  notes?: string | null;
  items?: UpdatePurchaseOrderItemInput[];
  /** W-1484: internal line notes, the ONLY writer of one (never inside `items`); header-class, no re-apply question. */
  lineNotes?: PurchaseOrderLineNoteInput[];
  /**
   * Required by the API when `items` (or the supplier) changes a PARTIAL/RECEIVED order:
   * `true` restates the COST (and supplier) of what was already received in stock and
   * average cost; `false` changes the document only. Never changes a received quantity.
   */
  reapplyInventory?: boolean;
}

/** `options.localErrorToast`: the editor renders every refusal itself (e.g. the bill-lock sentence), so the
 *  app-wide generic toast stays quiet. */
export function useUpdatePurchaseOrder(options?: LocalErrorToastOption) {
  const qc = useQueryClient();
  return useMutation({
    meta: options?.localErrorToast ? { localErrorToast: options.localErrorToast } : undefined,
    mutationFn: ({ id, ...data }: UpdatePurchaseOrderInput & { id: string }) =>
      apiClient.patch(`/inventory/purchase-orders/${id}`, data).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["inventory", "purchase-orders"] });
      qc.invalidateQueries({ queryKey: ["vendor-bills", "po-reconciliation"] });
      qc.invalidateQueries({ queryKey: ["inventory", "stock-position"] });
      // a re-apply moves stock + average cost, so the stock overview goes stale too
      qc.invalidateQueries({ queryKey: ["inventory"] });
    },
  });
}

export function useClosePurchaseOrder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiClient.post(`/inventory/purchase-orders/${id}/close`).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["inventory", "purchase-orders"] });
      qc.invalidateQueries({ queryKey: ["inventory", "stock-position"] });
    },
  });
}

/** W-3632: take back a close or a cancel. */
export function useReopenPurchaseOrder() {
  const qc = useQueryClient();
  return useMutation({
    meta: { localErrorToast: true }, // its one caller words the error
    mutationFn: (id: string) =>
      apiClient.post(`/inventory/purchase-orders/${id}/reopen`).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["inventory", "purchase-orders"] });
      qc.invalidateQueries({ queryKey: ["inventory", "stock-position"] });
    },
  });
}

/** W-1477 S2b: cancel a DRAFT or SENT PO with nothing received and no live bill (the server says why if not). */
export function useCancelPurchaseOrder() {
  const qc = useQueryClient();
  return useMutation({
    meta: { localErrorToast: true }, // its one caller words the error
    mutationFn: (id: string) =>
      apiClient.post(`/inventory/purchase-orders/${id}/cancel`).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["inventory", "purchase-orders"] }),
  });
}

// ─── Forecasting ──────────────────────────────────────────────────────────────

export function useForecasting() {
  return useQuery({
    queryKey: ["inventory", "forecasting"],
    queryFn: () => apiClient.get("/inventory/forecasting").then((r) => r.data),
  });
}

export function useUpdateReorderSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      productId,
      reorderPoint,
      reorderQty,
    }: {
      productId: string;
      reorderPoint: number;
      reorderQty: number;
    }) =>
      apiClient
        .patch(`/inventory/products/${productId}/reorder-settings`, { reorderPoint, reorderQty })
        .then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["inventory", "forecasting"] }),
  });
}
