import type { DiscountTaxBaseValue, RevenuePeriod } from "@routeflow/types";
import {
  keepPreviousData,
  useInfiniteQuery,
  useQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { statusToggleBody } from "../user-admin";
import { apiClient } from "../api-client";
import type {
  InventorySettings,
  LineComponentView,
  OrderCancelBlockedReason,
  BuyerEditClosedReason,
  UpdateInventorySettingsRequest,
  TripEligibilityRow,
  TripOrigin,
} from "@routeflow/types";
import type { InvoiceSendLock, InvoiceSendState } from "../invoice-send-state";
export type { TripEligibilityRow, TripIneligibleReason, TripOrigin } from "@routeflow/types";

export interface PaginationMeta {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

// ─── Dashboard ───────────────────────────────────────────────────────────────

export interface AdminDashboardStats {
  pendingOrders: number;
  activeRoutes: number;
  activeDrivers: number;
  totalCustomers: number;
  revenueThisMonth: number;
  invoicesOverdue: number;
  lowStockProducts: number;
  returnsToProcess: number;
}

/**
 * There is no single /dashboard/stats endpoint on the API, so we aggregate
 * the counts client-side from existing list endpoints using their `meta.total`
 * values (limit=1 keeps payloads small). The web dashboard does the same kind
 * of aggregation per-panel.
 */
async function fetchDashboardStats(): Promise<AdminDashboardStats> {
  const safeTotal = async (path: string, params?: Record<string, unknown>): Promise<number> => {
    try {
      const r = await apiClient.get(path, { params: { ...(params ?? {}), limit: 1 } });
      return Number(r.data?.meta?.total ?? 0);
    } catch {
      return 0;
    }
  };
  const safeGet = async <T>(path: string): Promise<T | null> => {
    try {
      const r = await apiClient.get(path);
      return r.data as T;
    } catch {
      return null;
    }
  };

  const [
    pendingOrders,
    activeDrivers,
    totalCustomers,
    invoicesOverdue,
    lowTotal,
    outOfStockTotal,
    returnsToProcess,
    routesResp,
    bookkeeping,
  ] = await Promise.all([
    safeTotal("/orders", { status: "PENDING" }),
    safeTotal("/drivers", { status: "ACTIVE" }),
    safeTotal("/customers"),
    // Use bookkeeping summary's overdueCount: SENT/VIEWED/PARTIAL with dueDate < now
    safeGet<{ overdueCount?: number }>("/bookkeeping/summary").then((r) =>
      Number(r?.overdueCount ?? 0),
    ),
    // Server's LOW filter matches `currentStock <= 5` which includes zeros /
    // negatives (out-of-stock). Subtract OUT_OF_STOCK to get items that are
    // actually low but still available to sell (1–5 units).
    safeTotal("/products", { stockStatus: "LOW" }),
    safeTotal("/products", { stockStatus: "OUT_OF_STOCK" }),
    safeTotal("/returns", { status: "PENDING" }),
    apiClient
      .get("/routes", { params: { limit: 100 } })
      .then((r) => r.data as { data: Array<{ runs?: Array<{ status?: string }> }> })
      .catch(() => ({ data: [] as Array<{ runs?: Array<{ status?: string }> }> })),
    safeGet<{ revenue?: number }>("/bookkeeping/summary"),
  ]);

  const activeRoutes = (routesResp.data ?? []).filter(
    (r) => r.runs?.[0]?.status === "IN_PROGRESS" || r.runs?.[0]?.status === "COMPLETED",
  ).length;

  return {
    pendingOrders,
    activeRoutes,
    activeDrivers,
    totalCustomers,
    revenueThisMonth: Number(bookkeeping?.revenue ?? 0),
    invoicesOverdue,
    lowStockProducts: Math.max(0, lowTotal - outOfStockTotal),
    returnsToProcess,
  };
}

export function useAdminDashboard() {
  return useQuery<AdminDashboardStats>({
    queryKey: ["admin", "dashboard"],
    queryFn: fetchDashboardStats,
    staleTime: 60_000,
    refetchInterval: 120_000,
  });
}

// ─── Orders (Admin) ───────────────────────────────────────────────────────────

export interface AdminOrder {
  id: string;
  orderNumber: string;
  status: string;
  urgent: boolean;
  subtotal: number;
  tax: number;
  total: number;
  customerId: string;
  shippingFee?: number | string;
  notes?: string;
  requestedDeliveryDate?: string;
  deliveredAt?: string;
  /** Carrier shipment tracking (when goods ship via a carrier, not our own route). */
  shippingCarrier?: string | null;
  shippingTrackingNumber?: string | null;
  shippedAt?: string | null;
  /**
   * ROUTE (default) = eligible for driver-route dispatch; SHIP = supplier/
   * carrier-shipped, excluded from every trip/route dispatch sweep. Every
   * order has one — not optional, just like the API's `@default(ROUTE)`.
   */
  fulfillPath: "ROUTE" | "SHIP" | "PICKUP";
  /** Walk-in counter sale (PICKUP + counterSale): never a POS-mode order (`isPosOrder`). */
  counterSale?: boolean | null;
  /** `GET /orders/:id` only: why the server will not cancel the order (the parcel is with the carrier). */
  cancelBlockedReason?: OrderCancelBlockedReason | null;
  /** Row 673: `GET /orders/:id`'s fulfil-path lock (the PATCH's own predicate); read, never derived from the status. */
  fulfillPathLocked?: boolean | null;
  createdAt: string;
  customer?: {
    id: string;
    businessName: string;
    contactName?: string;
    phone?: string;
    /** Mobile number — preferred for WhatsApp/SMS over the landline `phone`. */
    mobile?: string;
    email?: string;
    /** SA-740: the shared counter walk-in customer (a return from its order must name that sale). */
    isWalkIn?: boolean | null;
  };
  lineItems: Array<{
    id: string;
    /** Null for an unlisted (ad-hoc, non-catalog) line — `name` carries the label. */
    productId: string | null;
    /** Free-text label for an unlisted line (productId null, priceType "MANUAL"). */
    name?: string | null;
    qty: number;
    /**
     * Total pieces already invoiced across all partial invoices for this
     * order line. The split-invoice flow reads `qty - invoicedQty` to
     * compute "remaining" — without this exposed in the type, the screens
     * had to cast through `any`, which masked stale-cache bugs.
     */
    invoicedQty?: number;
    /** RF-4: regulated category tax the server folded into order.total. */
    categoryTaxAmount?: number;
    /**
     * When the operator split a boxed product, `boxes` + `pieces` are stored
     * alongside the total `qty`. The line subtotal uses BOX-price proration
     * (unitPrice × (boxes + pieces / unitsPerBox)) — see `@routeflow/pricing`.
     */
    boxes?: number | null;
    pieces?: number | null;
    unitPrice: number;
    /** Catalog base for an override line; unitPrice > originalPrice = upsell. */
    originalPrice?: number | null;
    /** STANDARD | SPECIAL | DISCOUNTED | MANUAL | PROMO. */
    priceType?: string;
    subtotal: number;
    /** BUY_N_GET_M snapshot: whole free SELLING units (BOXES on a boxed line).
     *  `subtotal` already nets them off — an edit preview that recomputes the
     *  line MUST subtract them too or it shows the line at full price. */
    promoFreeUnits?: number | null;
    status: string;
    /** Cumulative qty actually delivered (route completeStop flow) — 0, not null, until then. */
    deliveredQty?: number | null;
    /** Sale-time box-size snapshot; the live `product.unitsPerBox` is only a fallback. */
    unitsPerBox?: number | null;
    /** units_v1: the unit this line is sold by ("Case"…); null on a plain piece/pack line. */
    unitLabel?: string | null;
    overrideReason?: string | null;
    /** Per-line note — carried onto the invoice line (buyer-visible). */
    notes?: string | null;
    product?: {
      id?: string;
      name: string;
      unit: string;
      unitsPerBox?: number | null;
      pricePerUnit?: number | string;
      averageCost?: number | string | null;
      category?: string | null;
      /** SKU line + read-time variant-name composition on the order-detail card (`GET /orders/:id`
       *  selects these; see `apps/api/src/orders/orders.service.ts` findOne). */
      sku?: string | null;
      variantName?: string | null;
      parentProductId?: string | null;
      parent?: { name: string } | null;
    } | null;
  }>;
  /**
   * Invoices linked to this order (present on non-DRAFT orders — the API returns
   * them from GET /orders/:id). Mirrors web's Invoice card: a CONFIRMED order can
   * already have a draft invoice, which mobile now surfaces + can open.
   */
  invoices?: Array<{
    id: string;
    invoiceNumber: string;
    status: string;
    total: number;
    balanceDue?: number;
    // #2404: `creditNote` is attached by the order read; `autoApplied` is SA-436 PR-1's column.
    payments?: Array<{
      id: string;
      amount: number | string;
      creditNoteId?: string | null;
      autoApplied: boolean;
      createdAt?: string | null;
      creditNote?: {
        id: string;
        creditNoteNumber: string;
        reason?: string | null;
        autoApplied?: boolean;
      } | null;
    }>;
  }>;
  /**
   * P5-08 edit-window descriptor (server-computed). `editable` is the single source
   * of truth for whether items can be edited — mobile trusts it instead of
   * re-deriving from status, so it tracks the API gate (incl. post-delivery edits).
   */
  editWindow?: {
    editable: boolean;
    editableUntil: string | null;
    closedReason: BuyerEditClosedReason | null;
  };
  /**
   * Order-scoped credit-note intents (server: OrderCreditNote). Already returned
   * by GET /orders/:id's include — was untyped, forcing `as any` on the detail screen.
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
      amountUsed?: number | string;
      status: string;
      expiresAt?: string | null;
    };
  }>;
}

export function useAdminOrders(params?: {
  status?: string;
  search?: string;
  page?: number;
  limit?: number;
  urgent?: boolean;
  customerId?: string;
  /** PR-B: "which orders had this item?" — mirrors ListOrdersDto.productId. */
  productId?: string;
  /** Ad-hoc trips: filter the orders list to ROUTE-only or SHIP-only. */
  fulfillPath?: "ROUTE" | "SHIP";
}) {
  return useQuery<{ data: AdminOrder[]; meta: PaginationMeta }>({
    queryKey: ["admin", "orders", params],
    queryFn: () => apiClient.get("/orders", { params }).then((r) => r.data),
    staleTime: 30_000,
    refetchOnWindowFocus: true,
  });
}

export function useAdminOrder(id: string) {
  return useQuery<AdminOrder>({
    queryKey: ["admin", "orders", id],
    queryFn: () => apiClient.get(`/orders/${id}`).then((r) => r.data),
    enabled: !!id,
  });
}

export function useConfirmAdminOrder() {
  const qc = useQueryClient();
  return useMutation<AdminOrder, Error, string>({
    mutationFn: (id) =>
      apiClient.patch(`/orders/${id}/status`, { status: "CONFIRMED" }).then((r) => r.data),
    onSuccess: (_, id) => {
      qc.invalidateQueries({ queryKey: ["admin", "orders"] });
      qc.invalidateQueries({ queryKey: ["admin", "orders", id] });
    },
  });
}

export function useCancelAdminOrder() {
  const qc = useQueryClient();
  return useMutation<AdminOrder, Error, string>({
    mutationFn: (id) =>
      apiClient.patch(`/orders/${id}/status`, { status: "CANCELLED" }).then((r) => r.data),
    onSuccess: (_, id) => {
      qc.invalidateQueries({ queryKey: ["admin", "orders"] });
      qc.invalidateQueries({ queryKey: ["admin", "orders", id] });
    },
  });
}

// ─── Customers (Admin) ────────────────────────────────────────────────────────

export interface AdminCustomer {
  id: string;
  businessName: string;
  contactName?: string;
  phone?: string;
  email?: string;
  status: string;
  creditLimit?: number;
  /** Zeroes ALL invoice tax server-side — the builders' tax preview must match.
   *  Already returned by GET /customers(/:id); was simply untyped. */
  isTaxExempt?: boolean;
  /** C-9: the customer's own payment term ("Net 15"); the invoice composer opens on it. */
  defaultPaymentTerms?: string | null;
  userId?: string;
  createdAt: string;
}

export function useAdminCustomers(params?: {
  search?: string;
  status?: string;
  page?: number;
  limit?: number;
  /** "1" = only customers holding a license for a regulated category. */
  regulated?: string;
}) {
  return useQuery<{ data: AdminCustomer[]; meta: PaginationMeta }>({
    queryKey: ["admin", "customers", params],
    queryFn: () => apiClient.get("/customers", { params }).then((r) => r.data),
    staleTime: 60_000,
    refetchOnWindowFocus: true,
  });
}

export function useAdminCustomer(id: string) {
  return useQuery<AdminCustomer>({
    queryKey: ["admin", "customers", id],
    queryFn: () => apiClient.get(`/customers/${id}`).then((r) => r.data),
    enabled: !!id,
  });
}

// ─── Invoices (Admin) ─────────────────────────────────────────────────────────

export interface AdminInvoice {
  /** C-10 (SA-1141 R7): the server-stamped discount tax base; absent on an older server = LEGACY. */
  discountTaxBase?: DiscountTaxBaseValue;
  /** H4: sent back as `expectedUpdatedAt` on PATCH /invoices/:id (409 INVOICE_STALE when behind). */
  updatedAt?: string;
  id: string;
  invoiceNumber: string;
  /** P-4: derived by the API; absent = never revised / not overpaid (nothing shown). */
  revisedAt?: string | null;
  overpaidBy?: number | null;
  status: string;
  total: number;
  subtotal: number;
  taxAmount?: number;
  discount?: number;
  shippingFee?: number;
  dueDate?: string;
  issueDate?: string;
  balanceDue?: number;
  paidAmount?: number;
  /** Confirmed credit-note applications (B421) — reduces balanceDue but is
   *  never cash received. */
  creditApplied?: number;
  /** Confirmed advance-payment applications (B421) — same treatment. */
  advanceApplied?: number;
  isOverdue?: boolean;
  /** Order this invoice was generated from. Raw scalar the API already returns
   *  (findOne/findAll use Prisma `include`, not a restrictive `select`) — was
   *  simply untyped on mobile until P10-REG-C. */
  orderId?: string | null;
  /** Set when this invoice was cut by a delivery batch. Combined with orderId +
   *  order.status it identifies a "pending order mirror" the server refuses to
   *  edit/send (lib/invoices-logic.ts isPendingOrderMirror). Raw scalar,
   *  previously untyped — same situation as orderId. */
  deliveryBatchId?: string | null;
  /** The server's one answer to "is this a pending order mirror" (invoice detail only). Wins over
   *  the client derivation: only the server knows a shipped carrier order's invoice is unlocked. */
  pendingMirror?: boolean;
  /** #2088: the tracked email state ("emailed, modified since" ...) and the pre-delivery lock (staff detail reads). */
  sendState?: InvoiceSendState;
  sendLocked?: InvoiceSendLock | null;
  /** The server's default PDF stage (invoice detail only): a shipment invoice is "final" before delivery. */
  pdfVariant?: "draft" | "final";
  /** Invoice-level fields the mobile builders can now WRITE — all raw scalars
   *  the API already returned, previously untyped (needed to hydrate the edit
   *  screen and render Reference/Subject on the detail). */
  referenceNumber?: string | null;
  subject?: string | null;
  terms?: string | null;
  notes?: string | null;
  /** The linked order's status — drives the draft/final PDF default
   *  (deriveInvoiceVariant). Already returned by findOne's `include`, was untyped. */
  order?: {
    status?: string | null;
    orderNumber?: string | null;
    /** Row 401: walk-in counter sale (read by the paid-at-sale rule that hides the due date / terms). */
    counterSale?: boolean | null;
  } | null;
  /** Row 401: the server's one answer to "a counter sale paid at the till" — no due date / terms shown. */
  paidAtSale?: boolean;
  /** Set when this invoice was created as part of a regulated sale split;
   *  sibling invoices from the same split share this id. Same "already
   *  returned, just untyped" situation as orderId (P10-REG-C). */
  invoiceGroupId?: string | null;
  /** Carrier shipment tracking (when goods ship via a carrier, not our own route). */
  shippingCarrier?: string | null;
  shippingTrackingNumber?: string | null;
  shippedAt?: string | null;
  createdAt: string;
  customer?: { id: string; businessName: string; email?: string };
  payments?: Array<{
    id: string;
    amount: number;
    method: string;
    paymentNumber?: string;
    reference?: string;
    notes?: string;
    status?: string;
    bankCharges?: number;
    paidAt: string;
    createdAt: string;
    creditNote?: { id: string; creditNoteNumber: string; reason?: string | null } | null;
    creditNoteId?: string | null;
    advancePaymentId?: string | null;
  }>;
  /** W-1485: "category" = print category headings over the stored line order; null/absent on every older invoice. */
  lineGrouping?: string | null;
  items?: Array<{
    id: string;
    description: string;
    /** #2169: the system line kind ("NSF_FEE" for the bounce-fee line), null for a normal line. */
    systemKind?: string | null;
    /** W-1485: the product category name snapshotted onto the line; null/absent = no category. */
    productCategoryLabel?: string | null;
    qty: number;
    /** Boxed denomination snapshot — when set, unitPrice is the BOX price. */
    boxes?: number | null;
    pieces?: number | null;
    unitsPerBox?: number | null;
    /** units_v1: the line's own selling unit ("Case"…) when sold by a non-pack
     *  unit rather than loose pieces; null on a plain/pack line. B653 names it in
     *  `invoice-line-display.ts`'s qty text; B784 names it in the unit-aware-edit
     *  guard's refusal message. */
    unitLabel?: string | null;
    unitPrice: number;
    /** Catalog base for an override line; unitPrice > originalPrice = upsell. */
    originalPrice?: number | null;
    /** STANDARD | SPECIAL | DISCOUNTED | MANUAL | PROMO. */
    priceType?: string;
    subtotal: number;
    /** Flat dollars off this line; subtotal is stored POST-discount. */
    discount?: number | null;
    /** Tax fraction charged on the post-discount subtotal (0.08 = 8%). */
    taxRate?: number | null;
    /** Per-line note carried from the order line (buyer-visible). */
    notes?: string | null;
    /** #2717 M3: frozen sub-lines of a composed (mixed-pack) line; absent on a plain line. */
    components?: LineComponentView[];
    /** BUY_N_GET_M snapshot: whole free selling units on this line. MUST be
     *  round-tripped by an items PATCH — the server replaces every line, so
     *  dropping it re-prices an agreed BOGO line to full. */
    promoFreeUnits?: number | null;
    /** Product this line was cut from — needed to round-trip an items PATCH. */
    productId?: string | null;
  }>;
}

export function useAdminInvoices(params?: {
  status?: string;
  search?: string;
  page?: number;
  limit?: number;
  customerId?: string;
  isOverdue?: boolean;
  /** When true, return ONLY invoices that have a tracking number (shipments list). */
  shipped?: boolean;
  /** Issue-date range filter (YYYY-MM-DD) — already validated/applied server-side
   *  (ListInvoicesDto), just not previously exposed on this hook. Added for the
   *  P10-REG-C sibling-invoice lookup (scopes a customer's list to one exact
   *  issue date instead of relying on default-sort + a bare limit). */
  dateFrom?: string;
  dateTo?: string;
  /** Row 02 follow-up (LT-4): server sort, from the list API's allow-list. */
  sortBy?: "issueDate" | "dueDate" | "total";
  sortOrder?: "asc" | "desc";
}) {
  return useQuery<{ data: AdminInvoice[]; meta: PaginationMeta }>({
    queryKey: ["admin", "invoices", params],
    queryFn: () => apiClient.get("/invoices", { params }).then((r) => r.data),
    staleTime: 30_000,
    refetchOnWindowFocus: true,
  });
}

export function useAdminInvoice(id: string) {
  return useQuery<AdminInvoice>({
    queryKey: ["admin", "invoices", id],
    queryFn: () => apiClient.get(`/invoices/${id}`).then((r) => r.data),
    enabled: !!id,
  });
}

export function useVoidAdminInvoice() {
  const qc = useQueryClient();
  return useMutation<AdminInvoice, Error, string>({
    mutationFn: (id) => apiClient.post(`/invoices/${id}/void`).then((r) => r.data),
    onSuccess: (_, id) => {
      qc.invalidateQueries({ queryKey: ["admin", "invoices"] });
      qc.invalidateQueries({ queryKey: ["admin", "invoices", id] });
    },
  });
}

// ─── Products (Admin) ─────────────────────────────────────────────────────────

/**
 * Shape returned by `GET /products`. Note that Prisma Decimal columns
 * (`pricePerUnit`, `currentStock`) serialize to strings over JSON, so the
 * type reflects that and callers should coerce with `Number(...)` before
 * arithmetic. The Prisma schema field is `reorderPoint` (not `reorderLevel`).
 */
export interface AdminProduct {
  id: string;
  name: string;
  barcode?: string;
  sku?: string;
  unit: string;
  unitsPerBox?: number | null;
  pricePerUnit: number | string;
  priceTier2?: number | string;
  priceTier3?: number | string;
  priceTier4?: number | string;
  priceTier5?: number | string;
  standardCost?: number | string | null;
  currentStock: number | string;
  reorderPoint?: number | null;
  reorderQty?: number | null;
  isActive: boolean;
  /** Set when this product is a variant of another (self-referential). */
  parentProductId?: string | null;
  parent?: { id: string; name: string } | null;
  supplier?: { id: string; name: string };
  /** REG-2/REG-3: the product's regulated-section tag, if any. */
  trackedCategoryId?: string | null;
}

export type StockStatusFilter = "IN_STOCK" | "LOW" | "OUT_OF_STOCK";

export function useAdminProducts(
  params?: {
    search?: string;
    page?: number;
    limit?: number;
    stockStatus?: StockStatusFilter;
    isActive?: boolean;
    /** Regulated-section filter: "any" | "none" | a section id. */
    section?: string;
  },
  // Mirrors apps/mobile/lib/api/products.ts so a picker can gate its fetch
  // while closed.
  options?: { enabled?: boolean },
) {
  return useQuery<{ data: AdminProduct[]; meta: PaginationMeta }>({
    queryKey: ["admin", "products", params],
    queryFn: () => apiClient.get("/products", { params }).then((r) => r.data),
    staleTime: 60_000,
    enabled: options?.enabled ?? true,
  });
}

/**
 * Paged product list for scrollable screens. Pages through the WHOLE catalog
 * (the old single-shot `limit:100` call silently dropped everything past row
 * 100 — the "products missing on mobile" report). Key stays under
 * ["admin","products"] so the existing socket invalidation covers it.
 */
export function useAdminProductsInfinite(
  params?: {
    search?: string;
    stockStatus?: StockStatusFilter;
    isActive?: boolean;
    limit?: number;
    /** Regulated-section filter: "any" | "none" | a section id. */
    section?: string;
  },
  options?: { enabled?: boolean },
) {
  const limit = params?.limit ?? 50;
  return useInfiniteQuery({
    queryKey: ["admin", "products", "infinite", params],
    queryFn: ({ pageParam }) =>
      apiClient
        .get("/products", { params: { ...params, limit, page: pageParam } })
        .then((r) => r.data as { data: AdminProduct[]; meta: PaginationMeta }),
    initialPageParam: 1,
    getNextPageParam: (last) =>
      last.meta.page < last.meta.totalPages ? last.meta.page + 1 : undefined,
    staleTime: 15_000,
    // Every keystroke of the list's search mints a new query key. Without this
    // the rows blank to a spinner between debounced fetches; callers gate
    // `onEndReached` on `isPlaceholderData` so the stale page can't be paged.
    placeholderData: keepPreviousData,
    enabled: options?.enabled ?? true,
  });
}

// ─── Routes & Drivers (Admin) ─────────────────────────────────────────────────

export interface AdminRouteRunSummary {
  id: string;
  status: string; // "SCHEDULED" | "IN_PROGRESS" | "COMPLETED" | "CANCELLED"
  startedAt?: string;
  scheduledDate?: string;
}

/**
 * Shape returned by `GET /routes` (apps/api/src/routes/routes.service.ts:29).
 * It includes a `_count.stops` aggregate + the most-recent run (`runs[0]`).
 * Driver is NOT expanded; only `driverId` is returned.
 */
export interface AdminRoute {
  id: string;
  name: string;
  description?: string;
  isActive?: boolean;
  driverId?: string;
  /** SCHEDULED (the recurring templates list) or ADHOC (a one-shot trip). */
  kind?: "SCHEDULED" | "ADHOC";
  _count?: { stops: number };
  runs?: AdminRouteRunSummary[];
}

export interface AdminRouteDetailStop {
  id: string;
  customerId: string;
  customer?: { id: string; businessName: string };
  customerAddress?: {
    line1: string;
    line2?: string;
    city: string;
    state: string;
    zip: string;
    lat?: number;
    lng?: number;
  };
  stopNumber: number;
}

export interface AdminRouteDetail extends AdminRoute {
  stops?: AdminRouteDetailStop[];
}

export function useAdminRoutes(
  params?: {
    search?: string;
    isActive?: boolean;
    page?: number;
    limit?: number;
    /** Defaults server-side to SCHEDULED — pass "ADHOC" for the trips list. */
    kind?: "SCHEDULED" | "ADHOC";
  },
  options?: { enabled?: boolean },
) {
  return useQuery<{ data: AdminRoute[]; meta: PaginationMeta }>({
    queryKey: ["admin", "routes", params],
    queryFn: () => apiClient.get("/routes", { params }).then((r) => r.data),
    staleTime: 30_000,
    enabled: options?.enabled ?? true,
  });
}

export function useAdminRoute(id: string | null | undefined) {
  return useQuery<AdminRouteDetail>({
    queryKey: ["admin", "routes", id],
    queryFn: () => apiClient.get(`/routes/${id}`).then((r) => r.data),
    enabled: !!id,
    staleTime: 30_000,
  });
}

export interface AdminDriver {
  id: string;
  vehicleMake?: string;
  vehicleModel?: string;
  vehiclePlate?: string;
  /** Home base, set from the driver profile's Home Base fields. Coords are what the
   * DRIVER trip origin resolves from — without them `POST /trips` 400s. */
  homeAddress?: string | null;
  homeLat?: number | null;
  homeLng?: number | null;
  status: string;
  user?: {
    id: string;
    firstName: string;
    lastName: string;
    username: string;
  };
}

export function useAdminDrivers(
  params?: { status?: string; page?: number; limit?: number },
  options?: { enabled?: boolean },
) {
  return useQuery<{ data: AdminDriver[]; meta: PaginationMeta }>({
    queryKey: ["admin", "drivers", params],
    queryFn: () => apiClient.get("/drivers", { params }).then((r) => r.data),
    staleTime: 60_000,
    enabled: options?.enabled ?? true,
  });
}

// ─── Ad-hoc trips (Admin) ─────────────────────────────────────────────────────
//
// Backs the API's TripsModule (apps/api/src/trips): `GET /trips/eligibility`
// and `POST /trips`. Dispatching the created draft route still goes through
// the existing `POST /route-runs` endpoint — `useCreateTripRun` below is a
// separate, orderIds-aware mutation against that same endpoint, deliberately
// NOT an edit to `useCreateRun` in lib/api/routes.ts, so the scheduled-route
// template dispatch flow at (operator)/routes/[id].tsx (which never sends
// orderIds and must keep sweeping every eligible order for its stops) stays
// byte-identical.

/** GET /trips/eligibility?orderIds=a,b,c — enabled only once orders are picked. */
export function useTripEligibility(orderIds: string[]) {
  return useQuery<TripEligibilityRow[]>({
    queryKey: ["trips", "eligibility", orderIds],
    queryFn: () =>
      apiClient
        .get("/trips/eligibility", { params: { orderIds: orderIds.join(",") } })
        .then((r) => r.data),
    enabled: orderIds.length > 0,
  });
}

export interface CreateTripDto {
  orderIds: string[];
  name?: string;
  driverId?: string;
  origin: TripOrigin;
}

export interface CreatedTripRoute {
  id: string;
  name: string;
  kind: "ADHOC";
  driverId?: string | null;
  depotLat?: number | null;
  depotLng?: number | null;
  depotAddress?: string | null;
  stops?: AdminRouteDetailStop[];
}

/** POST /trips — creates a DRAFT ad-hoc route (kind: ADHOC). Zero order writes;
 *  orders only attach once the draft is dispatched via `useCreateTripRun`. */
export function useCreateTrip() {
  const qc = useQueryClient();
  return useMutation<CreatedTripRoute, Error, CreateTripDto>({
    mutationFn: (dto) => apiClient.post("/trips", dto).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin", "routes"] });
    },
  });
}

/**
 * POST /route-runs with `orderIds` — narrows the API's dispatch sweep (see
 * routes.service.ts `createRun`, WP3) to just the orders the trip builder
 * screen picked, instead of sweeping every currently-eligible order for the
 * draft route's stops.
 */
export function useCreateTripRun() {
  const qc = useQueryClient();
  return useMutation<
    { id: string },
    Error,
    {
      routeId: string;
      scheduledDate: string;
      driverId?: string;
      notes?: string;
      orderIds?: string[];
    }
  >({
    mutationFn: (dto) => apiClient.post("/route-runs", dto).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["route-runs"] });
      qc.invalidateQueries({ queryKey: ["admin", "routes"] });
    },
  });
}

// ─── Returns (Admin) ──────────────────────────────────────────────────────────

export interface AdminReturn {
  id: string;
  returnNumber?: string;
  status: string;
  reason: string;
  notes?: string;
  /** How a REFUNDED return was resolved (the list returns the whole row): drives the "Store credit" pill. */
  refundMethod?: string | null;
  creditNoteId?: string | null;
  createdAt: string;
  order?: { orderNumber: string };
  customer?: { businessName: string };
  items?: Array<{
    id: string;
    qty: number;
    reason: string;
    product?: { name: string };
  }>;
}

export function useAdminReturns(params?: { status?: string; page?: number; limit?: number }) {
  return useQuery<{ data: AdminReturn[]; meta: PaginationMeta }>({
    queryKey: ["admin", "returns", params],
    queryFn: () => apiClient.get("/returns", { params }).then((r) => r.data),
    staleTime: 30_000,
  });
}

// ─── Finance Dashboard ────────────────────────────────────────────────────────

export interface FinanceDashboard {
  revenue: number;
  expenses: number;
  netIncome: number;
  totalInvoiced: number;
  totalCollected: number;
  totalOutstanding: number;
}

export function useAdminFinanceDashboard() {
  return useQuery<FinanceDashboard>({
    queryKey: ["admin", "finance", "dashboard"],
    queryFn: () =>
      apiClient
        .get("/bookkeeping/dashboard")
        .then((r) => r.data)
        .catch(() => ({
          revenue: 0,
          expenses: 0,
          netIncome: 0,
          totalInvoiced: 0,
          totalCollected: 0,
          totalOutstanding: 0,
        })),
    staleTime: 120_000,
  });
}

// ─── Analytics ────────────────────────────────────────────────────────────────

export interface TopProduct {
  id: string;
  name: string;
  totalRevenue: number;
  unitsSold: number;
}
export interface TopCustomer {
  id: string;
  name: string;
  totalRevenue: number;
  orderCount: number;
}
/** Stop-level operational metrics on route/driver performance rows (mirrors
 *  web). Null = no measurable data in the window (no completed stops / no runs
 *  with both start and finish stamps) — distinct from a real 0. */
export interface RunOpsMetrics {
  onTimeRate: number | null;
  stopsPerHour: number | null;
  avgRunDurationMinutes: number | null;
}
export interface RoutePerformance extends RunOpsMetrics {
  id: string;
  name: string;
  totalRuns: number;
  completedRuns: number;
  completionRate: number;
}
export interface DriverPerformance extends RunOpsMetrics {
  id: string;
  name: string;
  totalDeliveries: number;
  completedDeliveries: number;
  completionRate: number;
}
export interface InventoryTurnover {
  id: string;
  name: string;
  unitsSold: number;
  currentStock: number;
  turnoverRate: number;
}
export interface DeadStock {
  id: string;
  name: string;
  currentStock: number;
  daysInactive: number;
}
export interface GrossMargin {
  revenue: number;
  cogs: number;
  grossProfit: number;
  grossMarginPct: number;
}
export interface SalesByCategory {
  category: string;
  revenue: number;
}

export function useAnalyticsRevenue(from?: string, to?: string) {
  return useQuery<RevenuePeriod[]>({
    queryKey: ["analytics", "revenue", from, to],
    queryFn: () =>
      apiClient
        .get("/analytics/revenue", { params: { from, to } })
        .then((r) => r.data)
        .catch(() => []),
    staleTime: 120_000,
  });
}
export function useAnalyticsTopProducts(metric = "revenue") {
  return useQuery<TopProduct[]>({
    queryKey: ["analytics", "products", "top", metric],
    queryFn: () =>
      apiClient
        .get("/analytics/products/top", { params: { metric } })
        .then((r) => r.data)
        .catch(() => []),
    staleTime: 120_000,
  });
}
export function useAnalyticsTopCustomers() {
  return useQuery<TopCustomer[]>({
    queryKey: ["analytics", "customers", "top"],
    queryFn: () =>
      apiClient
        .get("/analytics/customers/top")
        .then((r) => r.data)
        .catch(() => []),
    staleTime: 120_000,
  });
}
export function useAnalyticsRoutePerformance(from?: string, to?: string) {
  return useQuery<RoutePerformance[]>({
    queryKey: ["analytics", "routes", "performance", from, to],
    queryFn: () =>
      apiClient
        .get("/analytics/routes/performance", { params: { from, to } })
        .then((r) => r.data)
        .catch(() => []),
    staleTime: 120_000,
  });
}
export function useAnalyticsDriverPerformance(from?: string, to?: string) {
  return useQuery<DriverPerformance[]>({
    queryKey: ["analytics", "drivers", "performance", from, to],
    queryFn: () =>
      apiClient
        .get("/analytics/drivers/performance", { params: { from, to } })
        .then((r) => r.data)
        .catch(() => []),
    staleTime: 120_000,
  });
}
export function useAnalyticsGrossMargin(from?: string, to?: string) {
  return useQuery<GrossMargin>({
    queryKey: ["analytics", "gross-margin", from, to],
    queryFn: () =>
      apiClient
        .get("/analytics/gross-margin", { params: { from, to } })
        .then((r) => r.data)
        .catch(() => ({ revenue: 0, cogs: 0, grossProfit: 0, grossMarginPct: 0 })),
    staleTime: 120_000,
  });
}
export function useAnalyticsSalesByCategory(from?: string, to?: string) {
  return useQuery<SalesByCategory[]>({
    queryKey: ["analytics", "sales-by-category", from, to],
    queryFn: () =>
      apiClient
        .get("/analytics/sales-by-category", { params: { from, to } })
        .then((r) => r.data)
        .catch(() => []),
    staleTime: 120_000,
  });
}
export function useAnalyticsInventoryTurnover() {
  return useQuery<InventoryTurnover[]>({
    queryKey: ["analytics", "inventory", "turnover"],
    queryFn: () =>
      apiClient
        .get("/analytics/inventory/turnover")
        .then((r) => r.data)
        .catch(() => []),
    staleTime: 120_000,
  });
}
export function useAnalyticsDeadStock() {
  return useQuery<DeadStock[]>({
    queryKey: ["analytics", "inventory", "dead-stock"],
    queryFn: () =>
      apiClient
        .get("/analytics/inventory/dead-stock")
        .then((r) => r.data)
        .catch(() => []),
    staleTime: 120_000,
  });
}
export function useAnalyticsDso() {
  return useQuery<{ dso: number; count: number }>({
    queryKey: ["analytics", "dso"],
    queryFn: () =>
      apiClient
        .get("/analytics/dso")
        .then((r) => r.data)
        .catch(() => ({ dso: 0, count: 0 })),
    staleTime: 120_000,
  });
}
export function useAnalyticsAov(from?: string, to?: string) {
  return useQuery<{ aov: number }>({
    queryKey: ["analytics", "aov", from, to],
    queryFn: () =>
      apiClient
        .get("/analytics/aov", { params: { from, to } })
        .then((r) => r.data)
        .catch(() => ({ aov: 0 })),
    staleTime: 120_000,
  });
}

// ─── Reports ─────────────────────────────────────────────────────────────────

export interface ArAgingRow {
  bucket: string;
  count: number;
  total: number;
}
export interface SalesByCustomerRow {
  customerId: string;
  customerName: string;
  totalRevenue: number;
  orderCount: number;
}
export interface SalesByItemRow {
  productId: string;
  productName: string;
  totalRevenue: number;
  unitsSold: number;
}
export interface PaymentReceivedRow {
  id: string;
  invoiceNumber: string;
  customerName: string;
  amount: number;
  method: string;
  paidAt: string;
}
export interface ProfitLoss {
  revenue: number;
  cogs: number;
  grossProfit: number;
  expenses: number;
  netIncome: number;
  grossMarginPct: number;
}
export interface CustomerBalanceRow {
  customerId: string;
  customerName: string;
  totalInvoiced: number;
  totalPaid: number;
  balance: number;
}

export function useReportArAging() {
  return useQuery<ArAgingRow[]>({
    queryKey: ["reports", "ar-aging"],
    queryFn: () =>
      apiClient
        .get("/bookkeeping/reports/aging")
        .then((r) => r.data)
        .catch(() => []),
    staleTime: 120_000,
  });
}
export function useReportSalesByCustomer(from?: string, to?: string) {
  return useQuery<SalesByCustomerRow[]>({
    queryKey: ["reports", "sales-by-customer", from, to],
    queryFn: () =>
      apiClient
        .get("/bookkeeping/reports/sales-by-customer", { params: { from, to } })
        .then((r) => r.data)
        .catch(() => []),
    staleTime: 120_000,
  });
}
export function useReportSalesByItem(from?: string, to?: string) {
  return useQuery<SalesByItemRow[]>({
    queryKey: ["reports", "sales-by-item", from, to],
    queryFn: () =>
      apiClient
        .get("/bookkeeping/reports/sales-by-item", { params: { from, to } })
        .then((r) => r.data)
        .catch(() => []),
    staleTime: 120_000,
  });
}
export function useReportPaymentsReceived(from?: string, to?: string) {
  return useQuery<PaymentReceivedRow[]>({
    queryKey: ["reports", "payments-received", from, to],
    queryFn: () =>
      apiClient
        .get("/bookkeeping/reports/payments-received", { params: { from, to } })
        .then((r) => r.data)
        .catch(() => []),
    staleTime: 120_000,
  });
}
export function useReportProfitLoss(from?: string, to?: string) {
  return useQuery<ProfitLoss>({
    queryKey: ["reports", "pl", from, to],
    queryFn: () =>
      apiClient
        .get("/bookkeeping/reports/pl", { params: { from, to } })
        .then((r) => r.data)
        .catch(() => ({
          revenue: 0,
          cogs: 0,
          grossProfit: 0,
          expenses: 0,
          netIncome: 0,
          grossMarginPct: 0,
        })),
    staleTime: 120_000,
  });
}
export function useReportCustomerBalance() {
  return useQuery<CustomerBalanceRow[]>({
    queryKey: ["reports", "customer-balance"],
    queryFn: () =>
      apiClient
        .get("/bookkeeping/reports/customer-balance")
        .then((r) => r.data)
        .catch(() => []),
    staleTime: 120_000,
  });
}

// ─── Settings ─────────────────────────────────────────────────────────────────

export interface BusinessSettings {
  businessName?: string;
  ownerName?: string;
  phone?: string;
  email?: string;
  street?: string;
  city?: string;
  zip?: string;
  taxRate?: number;
  /** IANA zone of the business (GET /settings). */
  timezone?: string | null;
  /** The business's default customer notes for new invoices (GET /settings; "" when unset). */
  invoiceNotes?: string;
}

export interface AppUser {
  id: string;
  username: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  role: string;
  /** ACTIVE | INACTIVE | SUSPENDED (the API sends status, never isActive). */
  status: string;
  createdAt: string;
}

export function useBusinessSettings() {
  return useQuery<BusinessSettings>({
    queryKey: ["settings"],
    queryFn: () =>
      apiClient
        .get("/settings")
        .then((r) => r.data)
        .catch(() => ({})),
    staleTime: 300_000,
  });
}

export function useUpdateBusinessSettings() {
  const qc = useQueryClient();
  return useMutation<BusinessSettings, Error, BusinessSettings>({
    mutationFn: (data) => apiClient.patch("/settings", data).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["settings"] }),
  });
}

/** GET /settings/invoice: read here only for the business default terms (the customer screen Terms row, R-454). */
export function useInvoiceSettings() {
  return useQuery<{ defaultTerms?: string | null }>({
    queryKey: ["invoice-settings"],
    queryFn: () => apiClient.get("/settings/invoice").then((r) => r.data),
  });
}

/** GET/PATCH /settings/inventory — the business-wide out-of-stock ordering setting. */
export function useInventorySettings() {
  return useQuery<InventorySettings>({
    queryKey: ["inventory-settings"],
    queryFn: () => apiClient.get("/settings/inventory").then((r) => r.data),
  });
}

export function useUpdateInventorySettings() {
  const qc = useQueryClient();
  return useMutation<InventorySettings, Error, UpdateInventorySettingsRequest>({
    mutationFn: (data) => apiClient.patch("/settings/inventory", data).then((r) => r.data),
    onSuccess: (saved) => qc.setQueryData(["inventory-settings"], saved),
  });
}

export function useAdminUsers(params?: {
  search?: string;
  status?: string;
  page?: number;
  limit?: number;
}) {
  return useQuery<{ data: AppUser[]; meta: PaginationMeta }>({
    queryKey: ["admin", "users", params],
    queryFn: () =>
      apiClient
        .get("/users", { params: { limit: 100, ...params } })
        .then((r) => {
          // The API answers status ("ACTIVE" | "INACTIVE" | "SUSPENDED"); consumers read it via isUserActive
          // (lib/user-admin), and the status toggle sends { status } back (Perms PR1).
          const raw = r.data as { data?: AppUser[]; meta?: PaginationMeta };
          const list = raw.data ?? [];
          return {
            data: list,
            meta: raw.meta ?? { total: list.length, page: 1, limit: 100, totalPages: 1 },
          };
        })
        .catch(() => ({
          data: [] as AppUser[],
          meta: { total: 0, page: 1, limit: 100, totalPages: 0 },
        })),
    staleTime: 60_000,
  });
}

/** Admin only (POST /users/operator is TENANT_ADMIN-only). No screen calls it today; gate any caller on isAccountAdmin. */
export function useCreateAdminUser() {
  const qc = useQueryClient();
  return useMutation<
    AppUser,
    Error,
    {
      firstName: string;
      lastName: string;
      username: string;
      email?: string;
      role: string;
      password: string;
    }
  >({
    mutationFn: (data) => apiClient.post("/users/operator", data).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["admin", "users"] }),
  });
}

/** Admin only (PATCH /users/:id/status is TENANT_ADMIN-only): flips a team member between ACTIVE and INACTIVE. */
export function useToggleUserStatus() {
  const qc = useQueryClient();
  // `currentStatus` is the user's status NOW; statusToggleBody sends the opposite.
  return useMutation<AppUser, Error, { id: string; currentStatus: string }>({
    mutationFn: ({ id, currentStatus }) =>
      apiClient
        .patch(`/users/${id}/status`, statusToggleBody({ status: currentStatus }))
        .then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["admin", "users"] }),
  });
}
