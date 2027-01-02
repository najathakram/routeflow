import { useStaffAccess } from "../staff-access";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "../api-client";
import { invalidateInvoiceMoney } from "./invoices";
import type { ChangeRequest, ChangeRequestResolveAction } from "@/lib/change-requests";
import { fetchPdfBlob } from "../fetch-pdf-blob";
import { savedWithoutInvoice, type OrderStatusGroupValue } from "@routeflow/types";
import { isDefinitiveSaleRefusal, isSaleVoided } from "@routeflow/types/sale-attempt";
import type {
  ActiveOrderSummary,
  BatchShipRequest,
  BatchShipResult,
  PackingSlipsRequest,
  PackingSlipsResult,
  CancelImpact,
  CustomerPriceHistory,
  InlineReturnLinesRequest,
  LineComponentView,
  OrderInvoicesNeedReview,
  OrderPickupDueField,
  ToCollectState,
  PriceType,
  OrderCancelBlockedReason,
  BuyerEditClosedReason,
  LineEditModeFields,
  UpdateFromOrderInvoiceBlock,
  InvoiceOutOfStep,
  InvoiceRestated,
  OrderEditTotal,
} from "@routeflow/types";
import type { LocalErrorToastOption } from "@/lib/local-error-toast";
import type {
  BackToDeliveredView,
  FulfillPath,
  OrderEditRevertsSentField,
  OverrideStampView,
  RestrictionAck,
} from "@routeflow/types";
import { splitIdAck, type IdWithAck } from "@/lib/api/restriction-warning";
import { beginSaleInFlight, endSaleInFlight } from "@/lib/order-created-echo";
import type { HandOverSoldBy } from "@/lib/handover-stamp";
import type {
  DiscountTaxBaseValue,
  ReorderLinesRequest,
  ReorderLinesResponse,
} from "@routeflow/types";
import { isPriceEditRefusal } from "../price-rights-copy";

export type { ChangeRequest } from "@/lib/change-requests";

// `PriceType` re-exported from @routeflow/types (wave E / imp-10b R2: was
// declared identically here AND in `invoices.ts` — collapsed to one import).
export type {
  ActiveOrderSummary,
  CancelImpact,
  CustomerPriceHistory,
  PriceType,
} from "@routeflow/types";

export interface Order {
  id: string;
  orderNumber: string;
  /** The delivery run and stop the order sits on (staff reads). */
  routeRunId?: string | null;
  routeRunStopId?: string | null;
  /** B1659 N3: present on an edit response whose invoice could not be brought along (never on a plain read). */
  invoiceOutOfStep?: InvoiceOutOfStep | null;
  /** W-1763: present on an edit response that restated a sent or paid invoice (the customer holds the earlier one). */
  invoicesRestated?: InvoiceRestated[] | null;
  /** SA-1141 R7: the document's discount tax base, derived by the API; absent = LEGACY. */
  discountTaxBase?: DiscountTaxBaseValue;
  /** Row 372: the latest edit revision (GET /orders/:id); the edit save sends it back as `expectedRevisionNumber`. */
  revisionNumber?: number;
  /** W-1187: the CAS token of `PUT /orders/:id/line-order`; a reorder bumps it and returns the new one. */
  updatedAt?: string;
  /** W-1187 BR7: who last rearranged the lines (staff reads only; the buyer never gets it). */
  linesRearranged?: { by: "CUSTOMER" | "STAFF"; at: string };
  /** W-3138: the lines something was credited or returned on (staff only): never offered a family price. */
  creditedLineIds?: string[];
  customerId: string;
  customer?: {
    id: string;
    businessName: string;
    contactName?: string;
    phone?: string | null;
    mobile?: string | null;
    email?: string | null;
    /** a walk-in customer cannot be charged on account (the pickup hand-over's tender rules) */
    isWalkIn?: boolean | null;
  };
  status:
    "DRAFT" | "PENDING" | "CONFIRMED" | "OUT_FOR_DELIVERY" | "DELIVERED" | "REFUSED" | "CANCELLED";
  /** ROUTE = dispatched on a delivery route (default); SHIP = supplier/carrier-shipped, excluded from trip/route dispatch; PICKUP = order ahead, picked up at the store. */
  fulfillPath: FulfillPath;
  /** Walk-in counter sale (PICKUP + counterSale). Never a POS-mode order: see `isPosOrder` (pos-orders.ts). */
  counterSale?: boolean | null;
  /** Row 342, STAFF reads only (absent on a buyer read / older API): the register the order was handed over at. */
  registerKey?: string | null;
  /** Row 342, staff reads only: the cashier's display name the API built once; null = none stamped. */
  handedOverBy?: string | null;
  /** Row 342: the moment the hand-over moved the order to DELIVERED (the stamp line's time). */
  deliveredAt?: string | null;
  /** W-3761, staff reads only: the way back of a reopened order (server-judged); null = it was never delivered. */
  backToDelivered?: BackToDeliveredView | null;
  /** Row 342, staff reads only: the cashier relation (the API selects the username). */
  soldBy?: HandOverSoldBy | null;
  urgent: boolean;
  subtotal: number;
  tax: number;
  total: number;
  discountAmount?: number;
  shippingFee?: number | string;
  notes?: string;
  requestedDeliveryDate?: string;
  /** Business date the order actually happened on. Null = `createdAt` is the date. */
  orderDate?: string | null;
  /** Staff-only per-order commission override. `0` = exempt (no commission); `null`/absent = agent/customer default. */
  commissionRatePct?: number | string | null;
  templateId?: string;
  /** Who made the order (APP = the customer, online); only meant when `sourceRecorded`. */
  source?: string;
  sourceRecorded?: boolean;
  lineItems: OrderItem[];
  /** Invoices generated from this order (sibling split invoices share invoiceGroupId). */
  invoices?: Array<{
    id: string;
    invoiceNumber: string;
    status: string;
    total: number;
    updatedAt: string;
    /** W-3627: the invoice's own day (GET /orders/:id, staff reads). */
    issueDate?: string;
    /** The server's default PDF stage for this invoice: "final" once issued or settled at shipment. */
    pdfVariant?: "draft" | "final";
    /** Each line's STORED tax rate (a fraction) and nothing else of the line: the edit panel names a rate only from these. */
    items?: Array<{ taxRate?: number | string | null }>;
    /** CREDIT_NOTE payments only (server-scoped include), listed by the order's
     *  "Applied credits" panel (#2404). `creditNote` is attached by the order read
     *  (InvoicePayment has no relation); `autoApplied` is SA-436 PR-1's column. */
    payments?: Array<{
      id: string;
      amount: number | string;
      creditNoteId?: string | null;
      autoApplied: boolean;
      creditNote?: {
        id: string;
        creditNoteNumber: string;
        reason?: string | null;
        autoApplied?: boolean;
      } | null;
    }>;
  }>;
  /**
   * Credit-note intents applied to this order (join table — survives invoice
   * rebuilds because it never references invoice rows). `amount` null means
   * "up to the credit's remaining balance". `creditNote` carries the
   * display-only reason/status snapshot for the read-mode "Applied credits" list.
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
  /** Carrier shipment tracking (when goods ship via a carrier, not our own route). */
  shippingCarrier?: string | null;
  shippingTrackingNumber?: string | null;
  shippedAt?: string | null;
  /** P5-08: append-only edit history (one row per pre-dispatch edit). */
  revisions?: OrderRevision[];
  /** B1083: the server says this order cannot be cancelled ("WITH_CARRIER": the parcel is out). */
  cancelBlockedReason?: OrderCancelBlockedReason | null;
  /** W-861: the server refuses an items edit (a paid walk-in sale); Edit items is not offered. Never re-derived. */
  editItemsLocked?: boolean;
  /** B1372 (SA-1177 K2): the sent invoices saving an items edit turns back into drafts (the page confirms first). Never re-derived. */
  editRevertsSentInvoices?: OrderEditRevertsSentField["editRevertsSentInvoices"];
  /** P5-08: whether the order can still be edited directly (closes on dispatch). */
  editWindow?: {
    editable: boolean;
    editableUntil: string | null;
    closedReason: BuyerEditClosedReason | null;
  };
  /** B1116: STAFF-ONLY — whether the order's invoices need review (absent on buyer/driver reads and older API). */
  invoicesNeedReview?: OrderInvoicesNeedReview;
  /** SA-1026: STAFF reads only; derived by the server from the order's invoices. */
  toCollect?: ToCollectState;
  /** W-2667: STAFF reads only; what the counter hand-over will ask for. */
  pickupDue?: OrderPickupDueField["pickupDue"];
  /** P5-09: post-dispatch change requests, newest first (absent on older API). */
  changeRequests?: ChangeRequest[];
  /** P5-11: filtered relation counts from the LIST endpoint — `changeRequests`
   *  counts PENDING requests only (absent on detail payloads / older API). */
  _count?: { changeRequests?: number };
  createdAt: string;
}

/** P5-08: immutable post-edit snapshot of an order's line set + money totals. */
export interface OrderRevision {
  id: string;
  revisionNumber: number;
  editedByName?: string | null;
  editedByRole?: string | null;
  source: string;
  reason?: string | null;
  snapshot: {
    subtotal: number;
    tax: number;
    total: number;
    lineItems: Array<{
      productId: string | null;
      name: string | null;
      qty: number;
      unitPrice: number;
      subtotal: number;
    }>;
  };
  createdAt: string;
}

/** Row 510: a STAFF read also carries the override stamp (and may carry the resolved name); a buyer read never does. */
export interface OrderItem extends Partial<OverrideStampView>, Partial<LineEditModeFields> {
  restrictionOverrideByName?: string | null;
  id: string;
  /** Null for unlisted (ad-hoc, non-catalog) lines — `name` carries the label instead. */
  productId: string | null;
  product?: {
    id: string;
    name: string;
    unit: string;
    unitsPerBox?: number | null;
    averageCost?: string | number | null;
    category?: string | null;
    /** SKU line + read-time name composition (`displayProductName`) — `GET /orders/:id` only. */
    sku?: string | null;
    unitSku?: string | null;
    variantName?: string | null;
    parentProductId?: string | null;
    parent?: { name: string } | null;
  };
  /** Free-text label for an unlisted line (productId null, priceType "MANUAL"). */
  name?: string | null;
  qty: number;
  unitPrice: number;
  originalPrice?: number | null;
  priceType?: PriceType;
  overrideReason?: string | null;
  boxes?: number | null;
  pieces?: number | null;
  /** Sale-time box-size snapshot. Box math must use THIS, not the live product. */
  unitsPerBox?: number | null;
  /** units_v1: set when this line sells by a named unit (Case, Pallet, Piece…) — `boxes` is then
   *  the COUNT of that unit (never a physical box) and `qty` the base-piece total. Null = the pack. */
  unitLabel?: string | null;
  /** BUY_N_GET_M snapshot: whole free selling units on this line (boxes for a
   *  boxed line). Any local re-pricing MUST subtract it — otherwise the line
   *  previews at full price while the server bills the reduced subtotal. */
  promoFreeUnits?: number | null;
  /** W-3647: its discount in full, also while the line is too low for it. A raw answer carries text, or null: convert it. */
  lineDiscount?: number | string | null;
  /** SA-714: pieces sold past stock (staff-only, display only). The API serialises a Decimal, so a string. */
  backorderedPieces?: number | string | null;
  /** Server-stored line subtotal (the agreed money). Prefer this over recomputing. */
  subtotal?: number;
  /**
   * RF-4: server-stored per-line regulated (category) tax, already folded into the
   * order total. Sum the non-cancelled lines to render the "Regulated tax" line so
   * the displayed Subtotal + Tax + Regulated tax reconciles to `order.total`.
   */
  categoryTaxAmount?: number;
  /** Sale-time regulated section id (null for non-regulated lines). */
  trackedCategoryId?: string | null;
  status: string;
  notes?: string;
  /** Cumulative qty already covered by issued invoices for this item. */
  invoicedQty?: number;
  /** What the server would bill now, on an order billed in part; absent: `qty - invoicedQty`. */
  toBill?: number;
  /** W-3647: what the next bill has its part of, where that isn't the line's amount (the Split window). */
  toShare?: number;
  /** #2717 M3: frozen components of a composed (mixed-pack) line; absent on a plain line. */
  components?: LineComponentView[];
  /** Cumulative qty actually delivered — advanced by the route completeStop flow. */
  deliveredQty?: number;
}

interface PaginatedResponse<T> {
  data: T[];
  meta: { total: number; page: number; limit: number; totalPages: number };
}

/** The cache key of the list read below, shared with callers that reset it. */
export const ordersKey = (params?: unknown) => ["orders", params] as const;

export function useOrders(
  params?: {
    customerId?: string;
    /** PR-B: only orders containing at least one line for this product. */
    productId?: string;
    status?: string;
    statusGroup?: OrderStatusGroupValue;
    urgent?: boolean;
    fulfillPath?: "ROUTE" | "SHIP";
    page?: number;
    limit?: number;
    deliveryDateFrom?: string;
    deliveryDateTo?: string;
    /** Shipped on/after this date (`shippedAt`): the "Shipped this week" card + its list. */
    shippedFrom?: string;
    /** `false` = only orders with no tracking number yet ("Shipped, no tracking"). */
    hasTracking?: boolean;
    /**
     * B144: composes with `customerId` and role scope (never swallowed by
     * either) — matches against order number OR the customer's business
     * name.
     */
    search?: string;
  },
  options?: { refetchInterval?: number; enabled?: boolean },
) {
  return useQuery<PaginatedResponse<Order>>({
    queryKey: ordersKey(params),
    queryFn: () => apiClient.get("/orders", { params }).then((r) => r.data),
    ...options,
  });
}

export const fetchOrder = (id: string): Promise<Order> =>
  apiClient.get(`/orders/${id}`).then((r) => r.data);

export function useOrder(id: string) {
  return useQuery<Order>({
    queryKey: ["orders", id],
    queryFn: () => fetchOrder(id),
    enabled: !!id,
  });
}

/**
 * Read-only preview behind the cancel confirmation. Fetched only while the
 * dialog is open (`enabled`) — the list has no use for it, and it is one query
 * per order otherwise.
 */
export function useCancelImpact(id: string, enabled = true) {
  return useQuery<CancelImpact>({
    queryKey: ["orders", id, "cancel-impact"],
    queryFn: () => apiClient.get(`/orders/${id}/cancel-impact`).then((r) => r.data),
    enabled: !!id && enabled,
    staleTime: 0,
  });
}

/**
 * A line item on order creation. EITHER a catalog line (`productId` set,
 * `unitPrice`/`boxes`/`pieces` optional) OR an unlisted ad-hoc line
 * (`name` set, NO `productId`, `unitPrice` REQUIRED, no boxes/pieces).
 */
export type CreateOrderItem =
  | {
      productId: string;
      qty: number;
      boxes?: number;
      pieces?: number;
      unitPrice?: number;
      /** #2696(c): required by the server when unitPrice moves off a special (tier) price. */
      overrideReason?: string;
      notes?: string;
    }
  | {
      name: string;
      qty: number;
      unitPrice: number;
      notes?: string;
    };

export function useCreateOrder(options?: LocalErrorToastOption) {
  const qc = useQueryClient();
  return useMutation<
    Order,
    Error,
    {
      customerId: string;
      items: CreateOrderItem[];
      notes?: string;
      urgent?: boolean;
      requestedDeliveryDate?: string;
      /** Business date (YYYY-MM-DD) for an order entered late. Staff-only; the API
       *  rejects a future date or one more than 2 years back. */
      orderDate?: string;
      discountAmount?: number;
      shippingFee?: number;
      /**
       * Operator's choice when an active draft/pending order already exists for the customer.
       * If omitted and an active order exists, the API responds 409 with the active-order
       * summary so the UI can prompt.
       */
      mergeChoice?: "merge" | "separate";
      /** Customer credit notes to apply to this order's invoice(s) at creation
       *  time — undefined/omitted leaves credits untouched. */
      appliedCreditNotes?: { creditNoteId: string; amount?: number }[];
      /** Staff-only per-order commission override; 0 = exempt. */
      commissionRatePct?: number;
      /** #2406: an inline return to capture in the SAME write as this order — `customerId`/
       *  `orderId` are DERIVED server-side from the order being created, never sent here (see
       *  CreateOrderDto.inlineReturn, apps/api/src/orders/orders.controller.ts). */
      inlineReturn?: InlineReturnLinesRequest;
      /** SA-484a: the B215 replay key, sent as the `Idempotency-Key` HEADER (never in the body),
       *  paired with `inlineReturn.returnKey` — one per save attempt, reused on its retries. */
      idempotencyKey?: string;
    } & RestrictionAck // row 510: the resubmit after a RESTRICTION_WARNING (rides in ...dto)
  >({
    meta: options?.localErrorToast ? { localErrorToast: options.localErrorToast } : undefined,
    mutationFn: ({ idempotencyKey, ...dto }) =>
      apiClient
        .post(
          "/orders",
          dto,
          idempotencyKey ? { headers: { "Idempotency-Key": idempotencyKey } } : undefined,
        )
        .then((r) => r.data),
    onSuccess: (_data, variables) => {
      qc.invalidateQueries({ queryKey: ["orders"] });
      // #2406: this create carried an inline return — refresh any "Returns on this order"
      // read (GET /returns?orderId=).
      if (variables.inlineReturn) qc.invalidateQueries({ queryKey: ["returns"] });
    },
  });
}

export interface CreateSaleDto extends RestrictionAck {
  customerId: string;
  items: {
    /** Omitted on a charge (W-2606), which sends `name` and `unitPrice` instead. */
    productId?: string;
    name?: string;
    qty: number;
    boxes?: number;
    pieces?: number;
    unitPrice?: number;
    notes?: string;
  }[];
  /** true = van/cash sale (order DELIVERED + invoice SENT). false = PENDING order + linked DRAFT invoice. */
  deliveredNow: boolean;
  /**
   * Delivery-date picker: when present it REPLACES `deliveredNow`'s binary.
   *  - deliveredOn <= today (tenant-tz calendar compare) → behaves as deliveredNow=true
   *    AND sets deliveredAt to that date (staff-only backdating).
   *  - deliveredOn > today → behaves as deliveredNow=false and sets
   *    requestedDeliveryDate = deliveredOn.
   * `deliveredNow` is still sent for backward compat; when both are present, `deliveredOn` wins.
   */
  deliveredOn?: string;
  notes?: string;
  discountAmount?: number;
  shippingFee?: number;
  requestedDeliveryDate?: string;
  /** Business date (YYYY-MM-DD) for a sale entered late. Staff-only. When set on a
   *  deliveredNow sale it also becomes `deliveredAt`, so omit it for a same-day sale. */
  orderDate?: string;
  /** Only when deliveredNow=false: send (issue) the draft invoice now instead of leaving it a draft. */
  send?: boolean;
  /** W-2627: an invoice-first draft. No stock moves and nothing is sent; refused with a delivery today or before. */
  asDraft?: boolean;
  /** Due date (YYYY-MM-DD) for the created invoice. Omit to fall back to the tenant's default terms. */
  dueDate?: string;
  /** Long-form Terms & Conditions text for the created invoice. Omit to fall back to the tenant default. */
  terms?: string;
  /** Customer credit notes to apply to this order's invoice(s) at creation
   *  time — undefined/omitted leaves credits untouched. */
  appliedCreditNotes?: { creditNoteId: string; amount?: number }[];
  /** W-3736: goods taken back with this sale (needs Orders access, a named customer, and not `asDraft`). */
  inlineReturn?: InlineReturnLinesRequest;
}

/**
 * "Bill now": create an order AND its invoice in one step (POST /orders/sell).
 * Guarantees the invoice is tied to an order. Returns the created invoice.
 */
export function useCreateSale() {
  const qc = useQueryClient();
  // Row 485: `idempotencyKey` travels as the Idempotency-Key HEADER (like the counter sale), never in the body.
  return useMutation<
    { id: string; invoiceNumber?: string; orderId?: string | null },
    Error,
    CreateSaleDto & { idempotencyKey?: string }
  >({
    // Row 485: an UNKNOWN outcome (a 5xx, a dropped connection, a body naming a committed sale) is rendered by the
    // page's lock panel alone; the global toast would contradict it. A definitive refusal still reaches the toast,
    // except a voided sale, which the page says in its own words (W-3296).
    meta: {
      localErrorToast: (err: unknown) => !isDefinitiveSaleRefusal(err) || isSaleVoided(err),
    },
    mutationFn: async ({ idempotencyKey, ...dto }) => {
      // W-1870 V2: while this sale is in flight its own "New order placed" echo waits for the reply (it names the order).
      const sale = beginSaleInFlight();
      try {
        const r = await apiClient.post(
          "/orders/sell",
          dto,
          idempotencyKey ? { headers: { "Idempotency-Key": idempotencyKey } } : undefined,
        );
        endSaleInFlight(sale, r.data);
        return r.data;
      } catch (err) {
        endSaleInFlight(sale);
        throw err;
      }
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["orders"] });
      qc.invalidateQueries({ queryKey: ["invoices"] });
    },
    // Row 466: the sale and its invoice exist even when the send step failed; with no answer they may.
    onError: (err) => {
      if (!isDefinitiveSaleRefusal(err)) {
        qc.invalidateQueries({ queryKey: ["orders"] });
        qc.invalidateQueries({ queryKey: ["invoices"] });
      }
    },
  });
}

/**
 * A customer's orders that still have un-invoiced quantity (qty > invoicedQty on any line item).
 * Backs the invoice screen's "Bill an existing order" flow.
 */
export function useUninvoicedOrders(customerId: string | null | undefined) {
  const query = useOrders(customerId ? { customerId, limit: 50 } : undefined);
  const orders = (query.data?.data ?? []).filter(
    (o) =>
      (!customerId || o.customerId === customerId) &&
      o.status !== "CANCELLED" &&
      (o.lineItems ?? []).some(
        (li) => (li.toBill ?? Number(li.qty) - Number(li.invoicedQty ?? 0)) > 0.001,
      ),
  );
  return { isLoading: query.isLoading, isError: query.isError, orders };
}

/**
 * Look up the most recent DRAFT/PENDING order for a customer (operator only).
 * Used by the create-order modal to ask the operator whether to merge or keep separate.
 */
export function useActiveOrderForCustomer(
  customerId: string | null | undefined,
  /** The path the order being built is on: the merge preview must look for the same target create would. */
  fulfillPath?: FulfillPath,
  /** Its delivery day: that day's order is offered before another day's. */
  requestedDeliveryDate?: string,
) {
  const params = { customerId, fulfillPath, requestedDeliveryDate };
  return useQuery<ActiveOrderSummary | null>({
    queryKey: ["orders", "active", customerId, fulfillPath, requestedDeliveryDate],
    queryFn: () => apiClient.get("/orders/active", { params }).then((r) => r.data),
    enabled: !!customerId,
  });
}

export const customerPriceHistoryOptions = (
  customerId: string | null | undefined,
  excludeInvoiceId?: string | null,
) => ({
  queryKey: [
    "orders",
    "price-history",
    customerId,
    ...(excludeInvoiceId ? (["invoice", excludeInvoiceId] as const) : []),
  ],
  queryFn: (): Promise<CustomerPriceHistory> =>
    apiClient
      .get("/orders/price-history", {
        params: { customerId, ...(excludeInvoiceId ? { excludeInvoiceId } : {}) },
      })
      .then((r) => r.data),
});

/**
 * Per-product last-given price for a customer. Fetched once when the customer
 * is selected so scanning is instant — no per-item API call needed.
 */
export function useCustomerPriceHistory(
  customerId: string | null | undefined,
  /** W-1870: the invoice being edited is not its own memory (the server resolves it and its order). */
  excludeInvoiceId?: string | null,
) {
  const { limited } = useStaffAccess(); // price history is closed to an invoicing access
  return useQuery<CustomerPriceHistory>({
    ...customerPriceHistoryOptions(customerId, excludeInvoiceId),
    enabled: !limited && !!customerId,
    staleTime: 60_000,
  });
}

/**
 * `localErrorToast`: the caller renders its own error UI (the orders list's bulk cancel shows ONE summary
 * toast), so the app-wide generic error toast must not also fire once per request.
 */
export function useUpdateOrderStatus(options?: LocalErrorToastOption) {
  const qc = useQueryClient();
  return useMutation<
    Order,
    Error,
    {
      id: string;
      status: string;
      reason?: string;
      backToDelivered?: boolean; // W-3761
      deliveredOn?: string;
    } & RestrictionAck
  >({
    meta: options?.localErrorToast ? { localErrorToast: options.localErrorToast } : undefined,
    mutationFn: ({ id, status, reason, ...ack }) =>
      apiClient.patch(`/orders/${id}/status`, { status, reason, ...ack }).then((r) => r.data),
    onSuccess: (_, { id }) => {
      qc.invalidateQueries({ queryKey: ["orders"] });
      return qc.invalidateQueries({ queryKey: ["orders", id] }); // W-3624: done once the open order is read again
    },
    // W-2934: the status DID save when only the invoice is missing: show it.
    onError: (err) => {
      if (savedWithoutInvoice(err)) void qc.invalidateQueries({ queryKey: ["orders"] });
    },
  });
}

export interface ItemUpdate {
  id?: string; // omitted for new items — the API creates them
  productId?: string; // for new catalog items, and on an existing line's UPDATE when
  // unitLabel is present (see unitLabel below — prepareUnitEditContext needs it to
  // preload the product/ladder; an id-only UPDATE against a plain-pack line silently
  // discards a bare unitLabel otherwise, see unit-line-edit.ts)
  /** Free-text label for a new unlisted line (no id, no productId) or a rename of one. */
  name?: string;
  action?: "CANCEL" | "DELETE" | "UPDATE";
  /** units_v1, STAFF ONLY: with `unitLabel` present, the COUNT of that unit (e.g. 4
   *  Cases) — never expanded to base pieces client-side, and boxes/pieces must be
   *  omitted (assertUnitLabelNamed refuses an unnamed qty/price edit of a unit line). */
  qty?: number;
  /** SA-1533 (s): an admin's take-off of a delivered line (CANCEL / DELETE) says nothing was delivered (0). W-2172: alone with `deliveredReason`, "never left us" on a stamped-then-cut line. */
  deliveredTo?: number;
  /** W-2172: "the customer has them" (true) on a stamped-then-cut line, or its undo (false); needs `deliveredReason`. */
  customerHas?: boolean;
  deliveredReason?: string;
  /** SA-1546 M2: the admin's opt-in to the server's delivered-line correction of a quantity change (server derives the figure). */
  correctDelivered?: true;
  /** Boxed split so the server prorates by BOX price (unitPrice is the box price).
   *  Omit for non-boxed lines — the server then charges unitPrice * qty. Never send
   *  alongside unitLabel (units_v1 lines are count + label only). */
  boxes?: number;
  pieces?: number;
  substituteProductId?: string;
  notes?: string;
  /** units_v1: sell this line by a named unit (Case, Pallet, Piece…) instead of the pack.
   *  Absent on an existing unit-aware line's edit is REFUSED server-side (409
   *  UNIT_AWARE_LINE), never interpreted as pieces — see unit-line-edit.ts
   *  assertUnitLabelNamed. Send `productId` alongside it (see above).
   *  null, on a substitution only: the new product's own pack. */
  unitLabel?: string | null;
  unitPrice?: number; // one-time per-line price override (DRAFT only, operator)
  overrideReason?: string; // optional note explaining the override
  priceTyped?: true; // W-3965: the stored price, typed again
}

export type OrderItemsSave = {
  id: string;
  items: ItemUpdate[];
  /** Sent once in place of `items` when the server refuses a price in them (403, nothing written). */
  withoutPriceRight?: ItemUpdate[];
  orderNotes?: string;
  replaceAll?: boolean;
  shippingFee?: number;
  discountAmount?: number;
  /**
   * Full desired credit-note selection (server diffs against the stored
   * intents) — undefined = leave credits untouched, [] = remove all.
   * Staff-only (operator/tenant-admin); the server ignores it otherwise.
   */
  appliedCreditNotes?: { creditNoteId: string; amount?: number }[];
  /** #2406: an inline return to capture in the SAME write as this edit — `customerId`/
   *  `orderId` are DERIVED server-side from the order being edited, never sent here (see
   *  UpdateOrderItemsDto.inlineReturn). */
  inlineReturn?: InlineReturnLinesRequest;
  /** Row 372: the `revisionNumber` the editor loaded; behind the server's latest it is 409 ORDER_REVISION_STALE. */
  expectedRevisionNumber?: number;
  /** B1372 N2: the staff confirmed the edit turns a sent invoice back into a draft (else 409 ORDER_EDIT_REVERTS_SENT_INVOICE). */
  ackSentRevert?: boolean;
  /** B1659 PR-C2: "Update invoice and save" (the order edit and the invoice update, all or nothing). */
  invoiceUpdate?: UpdateFromOrderInvoiceBlock;
} & RestrictionAck;

/** The one items PATCH: the save, and (W-3747) the same save asked only for its return's credit, or (`total`) its figures. */
export function patchOrderItems<T = Order>(
  { id, items, withoutPriceRight, ...rest }: OrderItemsSave & { previewReturn?: true },
  total = false,
): Promise<T> {
  const send = (lines: ItemUpdate[]) =>
    (total
      ? apiClient.post<T>(
          `/orders/${id}/items/total`,
          { items: lines, ...rest },
          { timeout: 10_000 },
        )
      : apiClient.patch<T>(`/orders/${id}/items`, { items: lines, ...rest })
    ).then((r) => r.data);
  return send(items).catch((err) => {
    if (withoutPriceRight && isPriceEditRefusal(err)) return send(withoutPriceRight);
    throw err;
  });
}

/** W-3683: what the save of this edit would store. Nothing is kept, so the save itself still asks about a sent invoice. */
export const askOrderEditTotal = (edit: OrderItemsSave & { previewReturn?: true }) =>
  patchOrderItems<OrderEditTotal>(
    { ...edit, ackSentRevert: true, expectedRevisionNumber: undefined },
    true,
  );

export function useUpdateOrderItems(
  options?: LocalErrorToastOption & { lineDeliveredToast?: boolean },
) {
  const qc = useQueryClient();
  return useMutation<Order, Error, OrderItemsSave>({
    meta: {
      // B1234: a delivered line's 409 LINE_ALREADY_DELIVERED is toasted here (mutation-error-toast), unless the page says it.
      lineDeliveredToast: options?.lineDeliveredToast ?? true,
      ...(options?.localErrorToast ? { localErrorToast: options.localErrorToast } : {}),
    },
    mutationFn: (save) => patchOrderItems(save),
    onSuccess: (data, variables) => {
      // B93: the response lacks fields the detail read has; merge, never replace (the refetch below completes it).
      qc.setQueryData<Order>(["orders", data.id], (old) => ({ ...old, ...data }));
      qc.invalidateQueries({ queryKey: ["orders"] });
      // #2406: this write carried an inline return — refresh the order-detail "Returns on
      // this order" panel (GET /returns?orderId=), which reads the server's own figures.
      if (variables.inlineReturn) qc.invalidateQueries({ queryKey: ["returns"] });
      // B1659 MF1: "Update invoice and save" changed the invoice too; refresh what shows it.
      if (variables.invoiceUpdate) qc.invalidateQueries({ queryKey: ["invoices"] });
    },
  });
}

/** W-1187: put the order's lines in the order the staff arranged them (every line id, the `updatedAt` the caller read). */
export function useReorderOrderLines() {
  return useMutation<ReorderLinesResponse, Error, { id: string } & ReorderLinesRequest>({
    // The order page renders every outcome itself (409 "changed on another screen", other errors "Couldn't move the line"):
    // the app-wide error toast would be a second toast for the same failure.
    meta: { localErrorToast: true },
    mutationFn: ({ id, ...body }) =>
      apiClient.put<ReorderLinesResponse>(`/orders/${id}/line-order`, body).then((r) => r.data),
  });
}

export function useToggleUrgent() {
  const qc = useQueryClient();
  return useMutation<Order, Error, string>({
    mutationFn: (id) => apiClient.patch(`/orders/${id}/urgent`).then((r) => r.data),
    onSuccess: (_, id) => {
      qc.invalidateQueries({ queryKey: ["orders"] });
      qc.invalidateQueries({ queryKey: ["orders", id] });
    },
  });
}

export function useReopenOrder() {
  const qc = useQueryClient();
  return useMutation<Order, Error, IdWithAck>({
    mutationFn: (v) => {
      const { id, ack } = splitIdAck(v);
      return (
        ack ? apiClient.post(`/orders/${id}/reopen`, ack) : apiClient.post(`/orders/${id}/reopen`)
      ).then((r) => r.data);
    },
    onSuccess: (_, v) => {
      const { id } = splitIdAck(v);
      qc.invalidateQueries({ queryKey: ["orders"] });
      qc.invalidateQueries({ queryKey: ["orders", id] });
    },
  });
}

export function useDeleteOrder(options?: LocalErrorToastOption) {
  const qc = useQueryClient();
  return useMutation<{ success: boolean }, Error, string>({
    meta: options?.localErrorToast ? { localErrorToast: options.localErrorToast } : undefined,
    mutationFn: (id) => apiClient.delete(`/orders/${id}`).then((r) => r.data),
    onSuccess: (_, id) => {
      qc.invalidateQueries({ queryKey: ["orders"] });
      qc.removeQueries({ queryKey: ["orders", id] });
    },
  });
}

export function useBulkDeleteOrders() {
  const qc = useQueryClient();
  return useMutation<{ deleted: number; errors: string[] }, Error, string[]>({
    mutationFn: (ids) => apiClient.delete("/orders/bulk", { data: { ids } }).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["orders"] }),
  });
}

/**
 * Record / update / clear the carrier shipment on an order.
 * Empty strings clear the carrier + tracking number. Returns the updated order.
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
    onSuccess: (data) => {
      // NEVER setQueryData here: PATCH /orders/:id/shipment returns a BARE order row
      // (no lineItems/customer/invoices), and writing it into the detail cache made the
      // order page throw on order.lineItems.filter — the "Application error" full-page
      // crash after adding a tracking number. Invalidate and let GET /orders/:id refill.
      qc.invalidateQueries({ queryKey: ["orders"] });
      qc.invalidateQueries({ queryKey: ["orders", data.id] });
    },
  });
}

/**
 * P5-11: resolve a PENDING change request from the dashboard (the "office").
 * The driver-at-stop mobile surface is the P10 wave. First resolution wins on
 * the server — a lost race returns 409 { code: "CHANGE_REQUEST_ALREADY_RESOLVED" };
 * callers treat that as "someone else got there first": toast + refetch, never
 * retry. onSettled invalidates on success AND error so a lost race immediately
 * pulls the winning resolution (and the merged totals) into view.
 */
export function useResolveChangeRequest() {
  const qc = useQueryClient();
  return useMutation<
    ChangeRequest,
    Error,
    // Row 510: an approval that would sell a restricted product answers 409 RESTRICTION_WARNING; "Sell anyway" re-sends
    // the SAME request plus the ack (lineKey `cr:<id>`), so the ack rides the body or the dialog would reopen forever.
    {
      orderId: string;
      crId: string;
      action: ChangeRequestResolveAction;
      reason?: string;
    } & RestrictionAck
  >({
    mutationFn: ({ orderId, crId, action, reason, ...ack }) =>
      apiClient
        .post(`/orders/${orderId}/change-requests/${crId}/resolve`, { action, reason, ...ack })
        .then((r) => r.data),
    onSettled: (_data, _err, { orderId }) => {
      qc.invalidateQueries({ queryKey: ["orders", orderId] });
      qc.invalidateQueries({ queryKey: ["orders"] });
    },
  });
}

export function usePatchOrderCommissionRate() {
  const qc = useQueryClient();
  return useMutation<Order, Error, { id: string; commissionRatePct: number | null }>({
    mutationFn: ({ id, commissionRatePct }) =>
      apiClient.patch(`/orders/${id}/commission-rate`, { commissionRatePct }).then((r) => r.data),
    onSuccess: (_d, vars) => qc.invalidateQueries({ queryKey: ["orders", vars.id] }),
  });
}

/** W-3627: a saved order's two days; the answer names each invoice that moved with the order day. The dialog words every refusal. */
export function usePatchOrderDates() {
  const qc = useQueryClient();
  return useMutation<
    { invoices: { invoiceNumber: string; issueDate: string; dueDate: string | null }[] },
    Error,
    { id: string; orderDate?: string; requestedDeliveryDate?: string | null }
  >({
    meta: { localErrorToast: true },
    mutationFn: ({ id, ...dto }) => apiClient.patch(`/orders/${id}/dates`, dto).then((r) => r.data),
    onSettled: () => invalidateInvoiceMoney(qc), // the orders too
  });
}

export function usePatchOrderFulfillPath(options?: LocalErrorToastOption) {
  const qc = useQueryClient();
  return useMutation<Order, Error, { id: string; fulfillPath: FulfillPath } & RestrictionAck>({
    meta: options?.localErrorToast ? { localErrorToast: options.localErrorToast } : undefined,
    mutationFn: ({ id, fulfillPath, ...ack }) =>
      apiClient.patch(`/orders/${id}/fulfill-path`, { fulfillPath, ...ack }).then((r) => r.data),
    onSuccess: (_d, vars) => qc.invalidateQueries({ queryKey: ["orders", vars.id] }),
  });
}

// ─── Batch ship + packing slips (#3168) ───────────────────────────────────────

/** Mark several carrier orders shipped in one request. Always 200 with a per-order outcome. */
export function useBatchShipOrders() {
  const qc = useQueryClient();
  return useMutation<BatchShipResult, Error, BatchShipRequest>({
    mutationFn: (req) => apiClient.post("/orders/batch-ship", req).then((r) => r.data),
    onSettled: () => qc.invalidateQueries({ queryKey: ["orders"] }),
  });
}

/** One PDF, a packing slip page per carrier order. Resolves the signed URL and its bytes (printable). */
export function usePackingSlips() {
  // IF-6a: an id list is orders (the batch bar); `{ invoiceIds }` prints from invoices.
  return useMutation<
    PackingSlipsResult & { blob: Blob | null },
    Error,
    string[] | PackingSlipsRequest
  >({
    mutationFn: async (input) => {
      const body: PackingSlipsRequest = Array.isArray(input) ? { orderIds: input } : input;
      const res = await apiClient
        .post<PackingSlipsResult>("/orders/packing-slips", body)
        .then((r) => r.data);
      const blob = res.url ? await fetchPdfBlob(res.url, apiClient) : null;
      return { ...res, blob };
    },
  });
}
