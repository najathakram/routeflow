import { useQuery, useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { apiClient } from "../api-client";
import { keptDraftInvoiceId, keptOrderId } from "../kept-draft-invoice";
import type { ChangeRequest } from "./change-requests";
import { creditsPendingFromError } from "../order-credits-pending";
import { splitIdAck, type IdWithAck } from "../restriction-warning";
import type {
  OverrideStampView,
  RestrictionAck,
  ActiveOrderSummary,
  BatchShipRequest,
  BatchShipResult,
  MyPermissions,
  PackingSlipsRequest,
  PackingSlipsResult,
  CancelImpact,
  CustomerPriceHistory,
  LineComponentView,
  OrderTrackingResponse,
  UnitAwareLineInput,
  BuyerEditClosedReason,
} from "@routeflow/types";
export type {
  ActiveOrderSummary,
  CancelImpact,
  CustomerPriceHistory,
  OrderTracking,
} from "@routeflow/types";

// ─── Types ────────────────────────────────────────────────────────────────────

/** Row 510: a STAFF read also carries the override stamp (and may carry the resolved name); a buyer read never does. */
export interface OrderItem extends Partial<OverrideStampView> {
  restrictionOverrideByName?: string | null;
  id: string;
  /** #2717 M3: frozen sub-lines of a composed (mixed-pack) line; absent on a plain line. */
  components?: LineComponentView[];
  /** Null for an unlisted (ad-hoc, non-catalog) line — `name` carries the label instead. */
  productId: string | null;
  /** Free-text label for an unlisted line (productId null, priceType "MANUAL"). */
  name?: string | null;
  product?: {
    id: string;
    name: string;
    unit: string;
    unitsPerBox?: number | null; // NEW — boxed-line steppers (at-door adjust, P10-POS-3)
    pricePerUnit?: number | string;
    /** units_v1 (SA-085f): the pack's tier-price columns — the unit picker's ladder ties to
     *  the SAME product record `resolveUnitPrice` prices with server-side. */
    priceTier2?: number | string | null;
    priceTier3?: number | string | null;
    priceTier4?: number | string | null;
    priceTier5?: number | string | null;
    averageCost?: number | string | null; // NEW
    category?: string | null; // NEW
    /** Row anatomy (order-ui T1/T8): SKU line + read-time variant-name composition — the order
     *  detail read (`GET /orders/:id`) selects these. */
    sku?: string | null;
    unitSku?: string | null;
    variantName?: string | null;
    parentProductId?: string | null;
    parent?: { name: string } | null;
  };
  qty: number;
  unitPrice: number;
  /** Catalog base for an override line; unitPrice > originalPrice = upsell. */
  originalPrice?: number | null;
  /** STANDARD | SPECIAL | DISCOUNTED | MANUAL | PROMO. */
  priceType?: string;
  /** Server-stored line subtotal (the agreed money). Prefer this over recomputing. */
  subtotal?: number;
  /**
   * RF-4: server-stored per-line regulated (category) tax, already folded into the
   * order total. Sum the non-cancelled lines to render the "Regulated tax" line.
   */
  categoryTaxAmount?: number;
  /** Boxed split persisted server-side; boxes==null means qty is in selling units. */
  boxes?: number | null;
  pieces?: number | null;
  /**
   * SALE-TIME box size for a box-split line (null on selling-unit lines). The
   * server already sends it (mirrors `apps/web/lib/api/orders.ts#OrderItem`);
   * declaring it is what lets `short-pick.ts#freeUnitSizeFor` prefer this
   * snapshot over the LIVE `product.unitsPerBox`, so a repacked product never
   * re-prorates an old line's free boxes at the new box size.
   */
  unitsPerBox?: number | null;
  /**
   * BUY_N_GET_M snapshot: whole free SELLING units on this line (BOXES for a
   * boxed line). The stored `subtotal` already nets them off — any local
   * recompute MUST pass them to `computeLineSubtotal` or it over-charges.
   */
  promoFreeUnits?: number | null;
  /** SA-714: pieces sold past stock (staff-only, display only). The API serialises a Decimal, so a string. */
  backorderedPieces?: number | string | null;
  /** Cumulative qty already covered by issued invoices for this item. */
  invoicedQty?: number;
  /** Cumulative qty already delivered — gates at-door adjustability (server: LINE_ALREADY_DELIVERED). */
  deliveredQty?: number; // NEW
  status: string;
  /**
   * B648: units_v1 — the unit this line is sold by ("Case"…); null on a plain
   * piece/pack line. The server already returns it on `GET /orders/:id`
   * (findOne's `lineItems` uses a plain `include`, so every OrderItem scalar
   * column comes through) — only this client type didn't declare it, so the
   * driver's short-pick screen had no way to know a line was unit-aware
   * (`lib/short-pick.ts#ShortPickLine.unitLabel`/`isUnitAwareLine`).
   */
  unitLabel?: string | null;
}

export type OrderStatus =
  | "DRAFT"
  | "PENDING"
  | "CONFIRMED"
  | "OUT_FOR_DELIVERY"
  | "PARTIALLY_DELIVERED"
  | "DELIVERED"
  | "REFUSED"
  | "CANCELLED";

export interface Order {
  id: string;
  orderNumber: string;
  status: OrderStatus;
  urgent: boolean;
  subtotal: number;
  tax: number;
  total: number;
  /** Optional flat shipping fee added to the order total (never taxed). */
  shippingFee?: number | string;
  notes?: string;
  driverNote?: string;
  requestedDeliveryDate?: string;
  deliveredAt?: string;
  /** Carrier shipment tracking (when goods ship via a carrier, not our own route). */
  shippingCarrier?: string | null;
  shippingTrackingNumber?: string | null;
  shippedAt?: string | null;
  lineItems: OrderItem[];
  createdAt: string;
  /** P5-09 post-dispatch change requests on this order, newest first. */
  changeRequests?: ChangeRequest[]; // NEW
  /** P5-08 edit-window gate — direct PATCH /items vs. change-request flow. */
  editWindow?: {
    editable: boolean;
    editableUntil: string | null;
    closedReason: BuyerEditClosedReason | null;
  }; // NEW
  /**
   * Order-scoped credit-note INTENTS (server: `OrderCreditNote`). `amount` is the
   * requested dollars — null means "up to the credit's remaining balance". Applied
   * dollars-so-far live on `invoices[].payments` (CREDIT_NOTE rows), not here.
   */
  orderCreditNotes?: Array<{
    id: string;
    creditNoteId: string;
    amount?: number | string | null;
    creditNote?: {
      id: string;
      creditNoteNumber: string;
      reason?: string | null;
      amount: number | string;
      amountUsed: number | string;
      status: string;
      expiresAt?: string | null;
    };
  }>;
  /** CREDIT_NOTE payments per invoice (present when `orderCreditNotes` is). */
  invoices?: Array<{
    id: string;
    invoiceNumber: string;
    status: string;
    total: number;
    payments?: Array<{ id: string; amount: number | string; creditNoteId: string | null }>;
  }>;
}

/** One order-selected credit-note intent in a create/edit payload. */
export interface AppliedCreditNoteInput {
  creditNoteId: string;
  /** Dollars to apply from this credit. Omit = up to the credit's remaining balance. */
  amount?: number;
}

export interface CreateOrderDto {
  items: { productId: string; qty: number }[];
  notes?: string;
  urgent?: boolean;
  requestedDeliveryDate?: string;
}

/**
 * A line on a create-order request. EITHER a catalog line (productId set,
 * unitPrice optional) OR an unlisted ad-hoc line (`name` set, NO productId,
 * unitPrice REQUIRED, never boxed). Mirrors the API contract.
 */
export type CreateOrderItemInput =
  | (UnitAwareLineInput & {
      productId: string;
      qty: number;
      boxes?: number;
      pieces?: number;
      /** One-time discounted price override (per catalog unit; box price for boxed). */
      unitPrice?: number;
      /** #2696(c): required by the server when unitPrice moves off a special (tier) price. */
      overrideReason?: string;
      /** Optional per-line note — carried onto the invoice line (buyer-visible). */
      notes?: string;
    })
  | {
      /** Free-text label for an unlisted (non-catalog) line. */
      name: string;
      qty: number;
      /** Required for unlisted lines — there is no catalog price to fall back to. */
      unitPrice: number;
      /** Optional per-line note — carried onto the invoice line (buyer-visible). */
      notes?: string;
    };

export interface CreateOrderAsDriverDto {
  customerId: string;
  /**
   * `qty` is total pieces. When the operator splits a boxed product into
   * boxes+pieces, also include those — the server recomputes `qty` from
   * them and uses them for line-subtotal proration (BOX price × box-equivalent).
   * An unlisted line is `{ name, qty, unitPrice }` (no productId/boxes/pieces).
   */
  items: CreateOrderItemInput[];
  /**
   * Save as a DRAFT (parked, resumable) instead of the default PENDING. A DRAFT
   * may have zero items server-side; it re-runs the license guard on the
   * DRAFT→PENDING "Submit for review" transition. Omit for a normal submit.
   */
  status?: "DRAFT" | "PENDING";
  notes?: string;
  /** Mark the order urgent at creation (same flag the detail-screen toggle sets). */
  urgent?: boolean;
  /** Requested delivery date as "YYYY-MM-DD" (server @IsDateString). */
  requestedDeliveryDate?: string;
  /** Order-level discount in currency (NOT `discount`). Only send when > 0. */
  discountAmount?: number;
  /** Optional flat shipping fee added to the order total (never taxed). Only send when > 0. */
  shippingFee?: number;
  /**
   * Fulfillment mode for this order. Omit for ROUTE (the server default and the
   * dispatch-eligible path); "SHIP" marks it carrier/supplier-shipped, which
   * excludes it from every trip/route sweep. Seeded from the customer's own
   * default in `NewOrderScreen`.
   */
  fulfillPath?: "ROUTE" | "SHIP" | "PICKUP";
  routeRunId?: string;
  routeRunStopId?: string;
  immediateDelivery?: boolean;
  /**
   * Operator's choice when an active draft/pending order already exists for the customer.
   * If omitted and an active order exists, the API responds 409 with the active-order
   * summary so the UI can prompt.
   */
  mergeChoice?: "merge" | "separate";
  /**
   * Credit notes to apply to this order's invoice(s). Omit = leave untouched;
   * [] = remove all; otherwise the FULL desired set (server diffs).
   */
  appliedCreditNotes?: AppliedCreditNoteInput[];
  /**
   * F30/R8: one uuid per CART SESSION, sent as the `Idempotency-Key` HEADER
   * (never in the body — the server reads it off the header only). A duplicate
   * POST under the same key — a timed-out request the operator retries, an
   * offline-queue replay — returns the ORIGINAL order instead of creating a
   * second one. Mint/reset it with `lib/order-submit-key`.
   */
  idempotencyKey?: string;
}

// ─── Queries ──────────────────────────────────────────────────────────────────

export function useMyOrders(params?: { status?: string; page?: number; limit?: number }) {
  return useQuery<{ data: Order[]; meta: any }>({
    queryKey: ["orders", "mine", params],
    queryFn: () => apiClient.get("/orders", { params }).then((r) => r.data),
    staleTime: 30_000,
  });
}

/**
 * The ONE order-detail query definition. `useOrder` and any `useQueries` fan-out
 * over several orders (the driver return screen reads a stop's orders at once)
 * must share it, so both land on the same cache entry instead of a second,
 * silently divergent fetch.
 */
export function orderQueryOptions(id: string) {
  return {
    queryKey: ["orders", id] as const,
    queryFn: (): Promise<Order> => apiClient.get(`/orders/${id}`).then((r) => r.data),
    enabled: !!id,
  };
}

export function useOrder(id: string) {
  return useQuery<Order>(orderQueryOptions(id));
}

/**
 * Imperative twin of {@link useCancelImpact}. The order screen's confirm is a
 * one-shot call, not a render, so it fetches the preview on demand rather than
 * paying for a query on every order view.
 */
export async function fetchCancelImpact(id: string): Promise<CancelImpact> {
  const r = await apiClient.get(`/orders/${id}/cancel-impact`);
  return r.data;
}

export function useCancelImpact(id: string, enabled = true) {
  return useQuery<CancelImpact>({
    queryKey: ["orders", id, "cancel-impact"],
    queryFn: () => apiClient.get(`/orders/${id}/cancel-impact`).then((r) => r.data),
    enabled: !!id && enabled,
    staleTime: 0,
  });
}

// ─── Mutations ────────────────────────────────────────────────────────────────

/**
 * Order data is cached under TWO key families: driver/customer surfaces read
 * ["orders", ...] while the OPERATOR list and detail (useAdminOrders /
 * useAdminOrder in admin.ts) read ["admin", "orders", ...]. Invalidating only
 * ["orders"] leaves the operator screens serving their cache for up to the 30s
 * staleTime — a deleted order kept sitting in the list until the next refresh.
 * Both prefixes also cover every per-id key beneath them, so these two calls
 * are the complete set. EVERY order mutation goes through this helper; do not
 * hand-roll the invalidation again, that is how the families drifted apart.
 *
 * Exported because a non-order mutation can release orders too: a terminal
 * route-run write (lib/api/routes.ts#useUpdateRunStatus, F11) unpins the
 * undelivered orders server-side, and the screen that cancels the run is the
 * OPERATOR one — which reads the ["admin", "orders"] family.
 */
export function invalidateOrderCaches(qc: QueryClient) {
  void qc.invalidateQueries({ queryKey: ["orders"] });
  void qc.invalidateQueries({ queryKey: ["admin", "orders"] });
}

/**
 * Both an item edit and a new-order submit can rewrite money OUTSIDE the
 * order itself, and neither used to tell the cache:
 *  - `resyncOrderInvoicesForEdit` rewrites the linked invoice(s) on every
 *    item edit (server: invoices.service.ts) — a mounted invoice screen kept
 *    showing the pre-edit total. The `invoice.updated` socket emit
 *    (useSocket.ts) is the primary fix; this covers the editing device when
 *    the socket is down.
 *  - Applying/creating a credit note against the order (both mutations accept
 *    `appliedCreditNotes`) changes that credit's remaining balance, but the
 *    server CLAMPS an over-application instead of rejecting it — so a stale
 *    ["credit-notes"] cache silently keeps advertising the OLD balance for up
 *    to its 60s staleTime, and the operator gets a truncated apply with no
 *    message telling them why.
 * Call this alongside {@link invalidateOrderCaches} from `useUpdateOrderItems`
 * and `useCreateOrderAsDriver` ONLY — other order mutations (status changes,
 * cancel, shipment, urgent toggle) don't touch either family.
 */
export function invalidateOrderMoneySideEffects(qc: QueryClient) {
  void qc.invalidateQueries({ queryKey: ["credit-notes"] });
  void qc.invalidateQueries({ queryKey: ["invoices"] });
  void qc.invalidateQueries({ queryKey: ["admin", "invoices"] });
}

export function useCreateOrder() {
  const qc = useQueryClient();
  return useMutation<Order, Error, CreateOrderDto>({
    mutationFn: (dto) => apiClient.post("/orders", dto).then((r) => r.data),
    onSuccess: () => invalidateOrderCaches(qc),
  });
}

/**
 * A line on a `POST /orders/sell` request. EITHER a catalog line (productId
 * set, boxed split optional) OR an unlisted ad-hoc line (`name` set, no
 * productId) — mirrors {@link CreateOrderItemInput}. Unlisted lines are NOT
 * filtered out here: the sale gate (`lib/sale-mode.ts`) already accounts for
 * them in its total-equality assertion, so they must ride along on the wire.
 */
export type CreateSaleItemInput =
  | {
      productId: string;
      qty: number;
      boxes?: number;
      pieces?: number;
      /** VU-4b: a unit-ladder level ("Case"); the server prices it off the ladder. */
      unitLabel?: string;
      unitPrice?: number;
      /** #2696(c) SA-558e: required when unitPrice moves off a special (tier) price. */
      overrideReason?: string;
      notes?: string;
    }
  | { name: string; qty: number; unitPrice: number; notes?: string };

/**
 * `POST /orders/sell` DTO — the van-sale "collapse" path (create order +
 * mark delivered + move stock + issue/send invoice in one call). Mirrors
 * web's `CreateSaleDto` (`apps/web/lib/api/orders.ts`) but deliberately
 * narrower:
 *  - NO `send`: the server ignores `dto.send` entirely (`orders.service.ts`
 *    ~1681-1685) — it's a dead field, so we don't pretend it does anything.
 *  - NO `discountAmount`: the sale gate (`saleModeGate`, WP1) only ever
 *    allows this path when the invoice-level discount is 0 (an invoice
 *    discount is silently dropped by `createInvoiceFromOrder`), so there is
 *    never a non-zero value to send.
 *  - NO `terms` / `dueDate`: this screen's sale mode has no long-form Terms &
 *    Conditions textarea (unlike web), and `saleModeGate` rule 4 makes the sale
 *    path ineligible as soon as the operator touches Due date or Terms — so the
 *    only due date there would ever be to send is the builder's hardcoded
 *    Net-30 default, which would override the tenant's configured
 *    `invoice.defaultTerms`. The server's default stays authoritative here.
 */
export interface CreateSaleDto extends RestrictionAck {
  customerId: string;
  items: CreateSaleItemInput[];
  /** true = van/cash sale (order DELIVERED + invoice SENT). false = PENDING order + linked DRAFT invoice. */
  deliveredNow: boolean;
  notes?: string;
  shippingFee?: number;
  /** Business date (YYYY-MM-DD) for a sale entered late. Omit for a same-day sale. */
  orderDate?: string;
}

/**
 * What `POST /orders/sell` actually resolves to: the created INVOICE, not the
 * order. `orders.service.ts` `createSale()` returns `invoicesService.send(inv.id)`
 * for a delivered-now sale and `invoices[0]` otherwise — neither payload carries
 * an `invoices` array. Web types it the same way (`apps/web/lib/api/orders.ts`).
 */
export interface CreatedSaleInvoice {
  id: string;
  invoiceNumber: string;
}

/**
 * "Bill now": create an order AND its invoice in one step (POST /orders/sell).
 * Mirrors web's `useCreateSale` — same cache invalidations as {@link useCreateOrder}
 * plus `["invoices"]`, since the sale also issues (and may send) an invoice.
 * Resolves to the created invoice ({@link CreatedSaleInvoice}).
 */
export function useCreateSale() {
  const qc = useQueryClient();
  // Row 485: `idempotencyKey` travels as the Idempotency-Key HEADER, never in the body.
  return useMutation<CreatedSaleInvoice, Error, CreateSaleDto & { idempotencyKey?: string }>({
    mutationFn: ({ idempotencyKey, ...dto }) =>
      apiClient
        .post(
          "/orders/sell",
          dto,
          idempotencyKey ? { headers: { "idempotency-key": idempotencyKey } } : {},
        )
        .then((r) => r.data),
    onSuccess: () => {
      invalidateOrderCaches(qc);
      qc.invalidateQueries({ queryKey: ["invoices"] });
    },
    // Row 466: the sale and its invoice exist even when the send step failed.
    onError: (err) => {
      if (keptDraftInvoiceId(err) || keptOrderId(err)) {
        invalidateOrderCaches(qc);
        qc.invalidateQueries({ queryKey: ["invoices"] });
      }
    },
  });
}

export function useCreateOrderAsDriver() {
  const qc = useQueryClient();
  return useMutation<Order, Error, CreateOrderAsDriverDto & RestrictionAck>({
    // `idempotencyKey` travels as a HEADER, never in the body (the same idiom
    // as `useCompleteWithPayment` in lib/api/routes.ts) — api-client also
    // preserves that header across an offline-queue replay, so a replayed cart
    // collapses onto the original order rather than duplicating it.
    mutationFn: ({ idempotencyKey, ...body }) =>
      apiClient
        .post(
          "/orders",
          body,
          idempotencyKey ? { headers: { "idempotency-key": idempotencyKey } } : {},
        )
        .then((r) => r.data),
    onSuccess: (_, vars) => {
      if (vars.routeRunId) qc.invalidateQueries({ queryKey: ["route-runs", vars.routeRunId] });
      invalidateOrderCaches(qc);
      invalidateOrderMoneySideEffects(qc);
    },
    // B1205: 503 ORDER_SAVED_CREDITS_PENDING means the order WAS saved - refresh like a success.
    onError: (err, vars) => {
      if (!creditsPendingFromError(err)) return;
      if (vars.routeRunId) qc.invalidateQueries({ queryKey: ["route-runs", vars.routeRunId] });
      invalidateOrderCaches(qc);
      invalidateOrderMoneySideEffects(qc);
    },
  });
}

export function useConfirmOrder() {
  const qc = useQueryClient();
  return useMutation<Order, Error, string>({
    mutationFn: (orderId) =>
      apiClient.patch(`/orders/${orderId}/status`, { status: "CONFIRMED" }).then((r) => r.data),
    onSuccess: () => {
      // Also route-runs so the "N to confirm" pill updates immediately.
      invalidateOrderCaches(qc);
      qc.invalidateQueries({ queryKey: ["route-runs"] });
    },
  });
}

export function useCancelOrder() {
  const qc = useQueryClient();
  return useMutation<Order, Error, string>({
    mutationFn: (id) =>
      apiClient.patch(`/orders/${id}/status`, { status: "CANCELLED" }).then((r) => r.data),
    onSuccess: () => invalidateOrderCaches(qc),
  });
}

/**
 * One entry in the replace-all edit-items payload. EITHER a catalog line
 * (productId set) OR a NEW unlisted line (`name` set, no productId). The
 * existing mobile edit-items flow sends the full id-less list (legacy
 * replace-all); unlisted lines slot in as `{ name, qty, unitPrice }`.
 */
/**
 * One entry in an incremental order-item edit (mirrors web's `ItemUpdate`).
 * All fields optional so a diff can express: an existing-line UPDATE (`id`+
 * `qty`…), a hard DELETE / soft CANCEL (`id`+`action`), a substitution
 * (`id`+`substituteProductId`), a new catalog line (`productId`…), or a new
 * unlisted line (`name`…). Only DTO-whitelisted keys — never spread a draft.
 * `notes` = per-line note carried onto the invoice line (buyer-visible).
 */
export interface UpdateOrderItemInput extends UnitAwareLineInput {
  id?: string;
  /**
   * units_v1: present ONLY alongside `unitLabel` on an UPDATE — an id-only edit of a line the
   * server doesn't already know is unit-aware silently discards the label otherwise
   * (`prepareUnitEditContext` only preloads the product when the STORED line already carries a
   * unitLabel or the dto item itself names a productId; a filed, unfixed server gap). Also the
   * ordinary "for new catalog items" field for every other branch.
   */
  productId?: string;
  name?: string;
  action?: "CANCEL" | "DELETE" | "UPDATE";
  qty?: number;
  boxes?: number;
  pieces?: number;
  substituteProductId?: string;
  unitPrice?: number;
  overrideReason?: string;
  notes?: string;
}

export function useUpdateOrderItems() {
  const qc = useQueryClient();
  return useMutation<
    Order,
    Error,
    {
      orderId: string;
      items: UpdateOrderItemInput[];
      /**
       * `false` (or omitted) = incremental merge: untouched lines (absent from
       * `items`) are left as-is, protecting invoiced qty + override history.
       * Only `true` replaces the whole line set.
       *
       * F30/R10 (B198): the server's old shape-inference heuristic — flip to
       * full-replace when every entry is id-less — is GONE, so omitting the flag
       * is now safe. Still pass `false` explicitly from the edit UI: it states
       * the intent at the call site rather than relying on the default.
       */
      replaceAll?: boolean;
      /**
       * Credit notes to apply to this order's invoice(s). Omit = leave untouched
       * (server intent survives edits); [] = remove all; otherwise the FULL
       * desired set.
       */
      appliedCreditNotes?: AppliedCreditNoteInput[];
    } & RestrictionAck // row 510: the resubmit after a RESTRICTION_WARNING
  >({
    mutationFn: ({ orderId, items, replaceAll, appliedCreditNotes, ...ack }) =>
      apiClient
        .patch(`/orders/${orderId}/items`, {
          items,
          replaceAll,
          ...(appliedCreditNotes !== undefined ? { appliedCreditNotes } : {}),
          ...ack,
        })
        .then((r) => r.data),
    onSuccess: () => {
      invalidateOrderCaches(qc);
      invalidateOrderMoneySideEffects(qc);
    },
  });
}

/**
 * Record / update / clear the carrier shipment on an order. Empty strings
 * clear the carrier + tracking number. Mirrors web's `useUpdateOrderShipment`.
 */
export function useUpdateOrderShipment() {
  const qc = useQueryClient();
  return useMutation<
    Order,
    Error,
    { id: string; shippingCarrier?: string; shippingTrackingNumber?: string }
  >({
    mutationFn: ({ id, ...dto }) =>
      apiClient.patch(`/orders/${id}/shipment`, dto).then((r) => r.data),
    onSuccess: () => invalidateOrderCaches(qc),
  });
}

export function useToggleOrderUrgent() {
  const qc = useQueryClient();
  return useMutation<Order, Error, { id: string; urgent: boolean }>({
    mutationFn: ({ id, urgent }) =>
      apiClient.patch(`/orders/${id}/urgent`, { urgent }).then((r) => r.data),
    onSuccess: () => invalidateOrderCaches(qc),
  });
}

export function useChangeOrderStatus() {
  const qc = useQueryClient();
  return useMutation<
    Order,
    Error,
    { id: string; status: OrderStatus; reason?: string } & RestrictionAck
  >({
    mutationFn: ({ id, status, reason, ...ack }) =>
      apiClient.patch(`/orders/${id}/status`, { status, reason, ...ack }).then((r) => r.data),
    onSuccess: () => {
      invalidateOrderCaches(qc);
      qc.invalidateQueries({ queryKey: ["route-runs"] });
    },
  });
}

/**
 * Reopen a CANCELLED order back to PENDING (`POST /orders/:id/reopen`,
 * OPERATOR-only). The server 400s if a PAID/PARTIAL/WRITTEN_OFF invoice exists
 * on the order — surface that message.
 *
 * A DELIVERED order canNOT be reopened at all: the server's transition table has
 * `DELIVERED: []` (see `lib/order-status-flow.ts`), so demoting it to CONFIRMED
 * always 400s with "Cannot transition from DELIVERED to CONFIRMED". Correcting
 * an already-delivered order means editing its items, not moving it backwards.
 */
export function useReopenOrder() {
  const qc = useQueryClient();
  return useMutation<Order, Error, IdWithAck>({
    mutationFn: (v) => {
      const { id, ack } = splitIdAck(v); // row 510: a reopen is re-judged, so it can carry an ack
      return (
        ack ? apiClient.post(`/orders/${id}/reopen`, ack) : apiClient.post(`/orders/${id}/reopen`)
      ).then((r) => r.data);
    },
    onSuccess: () => invalidateOrderCaches(qc),
  });
}

export function useCreateAdminOrder() {
  const qc = useQueryClient();
  return useMutation<
    Order,
    Error,
    {
      customerId: string;
      items: { productId: string; qty: number }[];
      notes?: string;
      urgent?: boolean;
      immediateDelivery?: boolean;
      mergeChoice?: "merge" | "separate";
    }
  >({
    mutationFn: (dto) => apiClient.post("/orders", dto).then((r) => r.data),
    onSuccess: () => invalidateOrderCaches(qc),
  });
}

/**
 * Look up the most recent DRAFT/PENDING order for a customer (operator only).
 * Used by the operator's create-order screen to ask whether to merge or keep separate.
 */
export function useActiveOrderForCustomer(
  customerId: string | null | undefined,
  /** The path the order being built is on (POS mode: PICKUP), so the preview finds the same merge target. */
  fulfillPath?: "ROUTE" | "SHIP" | "PICKUP",
) {
  return useQuery<ActiveOrderSummary | null>({
    queryKey: ["orders", "active", customerId, fulfillPath],
    queryFn: () =>
      apiClient
        .get("/orders/active", { params: { customerId, ...(fulfillPath ? { fulfillPath } : {}) } })
        .then((r) => r.data),
    enabled: !!customerId,
  });
}

/**
 * Per-product last-given price for a customer. Fetched once when the customer
 * is selected so scanning is instant — no per-item API call needed.
 */
export function useCustomerPriceHistory(customerId: string | null | undefined) {
  return useQuery<CustomerPriceHistory>({
    queryKey: ["orders", "price-history", customerId],
    queryFn: () =>
      apiClient.get("/orders/price-history", { params: { customerId } }).then((r) => r.data),
    enabled: !!customerId,
    staleTime: 60_000,
  });
}

export function useDeleteOrder() {
  const qc = useQueryClient();
  return useMutation<void, Error, string>({
    mutationFn: (id) => apiClient.delete(`/orders/${id}`).then(() => undefined),
    // The reported bug lived here: only ["orders"] was invalidated, so the
    // operator list (["admin","orders",…], 30s staleTime) kept showing the
    // deleted order until the next refresh.
    onSuccess: () => invalidateOrderCaches(qc),
  });
}

// ─── Tracking ─────────────────────────────────────────────────────────────────

// `OrderTracking` is the shared wire shape (#2095), re-exported at the top of this file.
export function useOrderTracking(orderId: string, orderStatus?: string) {
  return useQuery<OrderTrackingResponse>({
    queryKey: ["orders", orderId, "tracking"],
    queryFn: () => apiClient.get(`/orders/${orderId}/tracking`).then((r) => r.data),
    enabled: !!orderId && orderStatus === "OUT_FOR_DELIVERY",
    refetchInterval: 30_000,
    staleTime: 20_000,
  });
}

// ─── Batch ship + packing slips (#3168) — mirrors web's hooks. Online-only (not offline-queued). ───

/** Mark several carrier orders shipped in one request. Always 200 with a per-order outcome. */
export function useBatchShipOrders() {
  const qc = useQueryClient();
  return useMutation<BatchShipResult, Error, BatchShipRequest>({
    mutationFn: (req) => apiClient.post("/orders/batch-ship", req).then((r) => r.data),
    onSettled: () => invalidateOrderCaches(qc),
  });
}

/** One PDF, a packing slip page per carrier order; `url` is null when nothing was includable. */
export function usePackingSlips() {
  // IF-6a: an id list is orders (the batch bar); `{ invoiceIds }` prints from invoices.
  return useMutation<PackingSlipsResult, Error, string[] | PackingSlipsRequest>({
    mutationFn: (input) =>
      apiClient
        .post(
          "/orders/packing-slips",
          (Array.isArray(input) ? { orderIds: input } : input) satisfies PackingSlipsRequest,
        )
        .then((r) => r.data),
  });
}

/** IF-6a: `GET /users/me/permissions`, for showing the packing-slip action (the server still decides). */
export function useMyPermissionsForSlip() {
  return useQuery<MyPermissions>({
    queryKey: ["me", "permissions"],
    queryFn: () => apiClient.get<MyPermissions>("/users/me/permissions").then((r) => r.data),
    staleTime: 60_000,
  });
}
