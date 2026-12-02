import { keepPreviousData, useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "../api-client";
import type {
  PurchaseOrderPdfResponse,
  PurchaseOrderReceipt,
  PurchaseOrderStatus,
  SendPurchaseOrderRequest,
  StockPositionItem,
  StockPositionResponse,
} from "@routeflow/types";

// ─── Types ────────────────────────────────────────────────────────────────────

/**
 * Wave E / imp-10b, L-072: was a hand-typed local union with `"PARTIALLY_RECEIVED"`
 * where the schema says `PARTIAL` — now imported (aliased to this file's historical
 * local name) from `@routeflow/types`, pinned to the schema by `enum-parity.spec.ts`.
 */
export type POStatus = PurchaseOrderStatus;

export interface POItem {
  id: string;
  productId: string;
  product?: { id: string; name: string; unit: string; unitsPerBox?: number | null };
  // Prisma Decimals serialize as numeric strings over JSON — coerce with Number().
  qtyOrdered: number | string;
  qtyReceived: number | string;
  /** Per-PIECE cost at 4 dp — for costing only. On a boxed line it is a ROUNDED figure (B698). */
  unitCost: number | string;
  /**
   * The exact line total the server stored (`Decimal(10,2)`). B698: the document figure — render it,
   * never `qtyOrdered x unitCost`, which re-multiplies the rounded per-piece cost (see
   * `lib/po-line-subtotal.ts`). Optional only for rows older than the column.
   */
  totalCost?: number | string | null;
  /** Non-null = the cost was entered per case of this size (B677); null = per piece. */
  packSize?: number | null;
}

export interface PurchaseOrder {
  id: string;
  poNumber: string;
  status: POStatus;
  /** W-1477 S3b: `email` fills Send to supplier (null when the supplier has none). */
  supplier?: { id: string; name: string; email?: string | null };
  supplierId: string;
  items: POItem[];
  expectedDate?: string;
  notes?: string;
  /** Prisma `Decimal(10,2)` — serializes as a numeric string; coerce with `Number()`. */
  totalAmount?: number | string | null;
  createdAt: string;
  /** W-1477 S2b: stamped by send, close and cancel; null on POs from before (ISO). */
  sentAt?: string | null;
  closedAt?: string | null;
  cancelledAt?: string | null;
  /** The linked supplier bill, if any (the API's detail read includes it); a VOID one no longer blocks Cancel. */
  vendorBill?: { id: string; billNumber: string; status: string } | null;
  /** Detail response only (GET /purchase-orders/:id): the receipts history, newest first (W-1477 S2a). */
  receipts?: PurchaseOrderReceipt[];
}

export interface ReceivePODto {
  // Boxed lines send { boxes, pieces } (server converts to pieces);
  // a bare qtyReceived KEEPS meaning pieces.
  items: { itemId: string; qtyReceived?: number; boxes?: number; pieces?: number }[];
  notes?: string;
}

// ─── Queries ──────────────────────────────────────────────────────────────────

export function usePurchaseOrders(status?: POStatus) {
  return useQuery<{ data: PurchaseOrder[]; meta: any }>({
    queryKey: ["purchase-orders", status ?? "all"],
    queryFn: () =>
      apiClient
        .get("/inventory/purchase-orders", { params: status ? { status } : undefined })
        .then((r) => r.data),
    staleTime: 30_000,
  });
}

export function useOpenPurchaseOrders() {
  // Open = DRAFT or SENT or PARTIAL. Wave E / imp-10b, L-072: this third leg used
  // to send status: "PARTIALLY_RECEIVED", a value the server's PurchaseOrderStatus
  // enum has never had — the request always returned zero rows, so every
  // partially-received PO silently dropped out of the "Open" list.
  return useQuery<{ data: PurchaseOrder[]; meta: any }>({
    queryKey: ["purchase-orders", "open"],
    queryFn: async () => {
      const [draft, sent, partial] = await Promise.all([
        apiClient
          .get("/inventory/purchase-orders", { params: { status: "DRAFT" } })
          .then((r) => r.data),
        apiClient
          .get("/inventory/purchase-orders", { params: { status: "SENT" } })
          .then((r) => r.data),
        apiClient
          .get("/inventory/purchase-orders", { params: { status: "PARTIAL" } })
          .then((r) => r.data),
      ]);
      const data = [...(draft.data ?? []), ...(sent.data ?? []), ...(partial.data ?? [])].sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      );
      return { data, meta: { total: data.length } };
    },
    staleTime: 30_000,
  });
}

export function usePurchaseOrder(id: string) {
  return useQuery<PurchaseOrder>({
    queryKey: ["purchase-orders", id],
    queryFn: () => apiClient.get(`/inventory/purchase-orders/${id}`).then((r) => r.data),
    enabled: !!id,
  });
}

export interface Supplier {
  id: string;
  name: string;
  contactName?: string;
  phone?: string;
  email?: string;
  notes?: string;
}

export interface SupplierDto {
  name: string;
  contactName?: string;
  phone?: string;
  email?: string;
  notes?: string;
}

export function useSuppliers() {
  return useQuery<Supplier[]>({
    queryKey: ["suppliers"],
    queryFn: () => apiClient.get("/inventory/suppliers").then((r) => r.data),
    staleTime: 5 * 60_000,
  });
}

export function useCreateSupplier() {
  const qc = useQueryClient();
  return useMutation<Supplier, Error, SupplierDto>({
    mutationFn: (dto) => apiClient.post("/inventory/suppliers", dto).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["suppliers"] }),
  });
}

export function useUpdateSupplier() {
  const qc = useQueryClient();
  return useMutation<Supplier, Error, { id: string } & Partial<SupplierDto>>({
    mutationFn: ({ id, ...dto }) =>
      apiClient.patch(`/inventory/suppliers/${id}`, dto).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["suppliers"] }),
  });
}

// ─── Mutations ────────────────────────────────────────────────────────────────

export function useReceivePO() {
  const qc = useQueryClient();
  return useMutation<PurchaseOrder, Error, { id: string; dto: ReceivePODto }>({
    mutationFn: ({ id, dto }) =>
      apiClient.post(`/inventory/purchase-orders/${id}/receive`, dto).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["purchase-orders"] });
      qc.invalidateQueries({ queryKey: ["inventory"] });
      // W-1478: named outright (the prefix above already covers it) so a narrowed key cannot drop it.
      qc.invalidateQueries({ queryKey: ["inventory", "stock-position"] });
    },
  });
}

/**
 * W-1478: where each product stands (on hand, reserved, available, incoming, in drafts), the same read web's
 * purchase-order screens use. One request for every line: sorted unique ids. Mobile needs no debounce (a product
 * is picked on its own screen, not typed).
 */
export function useStockPositions(productIds: string[]) {
  const ids = Array.from(new Set(productIds.filter(Boolean))).sort();
  return useQuery<{ byId: Map<string, StockPositionItem>; reservedComplete: boolean }>({
    queryKey: ["inventory", "stock-position", ids.join(","), ""],
    queryFn: () =>
      apiClient
        .get<StockPositionResponse>("/inventory/stock-position", {
          params: { productIds: ids.join(",") },
        })
        .then((r) => ({
          byId: new Map(r.data.items.map((i) => [i.productId, i])),
          reservedComplete: r.data.reservedComplete,
        })),
    enabled: ids.length > 0,
    // Keep the last figures on screen while a newly picked product loads.
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
}

export function useCreatePO() {
  const qc = useQueryClient();
  return useMutation<PurchaseOrder, Error, any>({
    mutationFn: (dto) => apiClient.post("/inventory/purchase-orders", dto).then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["purchase-orders"] });
      qc.invalidateQueries({ queryKey: ["inventory", "stock-position"] });
    },
  });
}

/**
 * W-1477 S3b (web's `useSendPurchaseOrder`): `{ id }` only marks the PO sent; `{ id, email: true, to }` emails it to the
 * supplier with the PDF attached and marks it sent only when the email is delivered (the reply carries `sentTo`).
 */
export type SendPOInput = { id: string } & SendPurchaseOrderRequest;

export function useSendPO() {
  const qc = useQueryClient();
  return useMutation<PurchaseOrder & { sentTo?: string }, Error, SendPOInput>({
    mutationFn: ({ id, ...body }) =>
      apiClient
        .post(`/inventory/purchase-orders/${id}/send`, body.email ? body : undefined)
        .then((r) => r.data),
    onSuccess: (_, { id }) => {
      qc.invalidateQueries({ queryKey: ["purchase-orders"] });
      qc.invalidateQueries({ queryKey: ["inventory", "stock-position"] });
      qc.invalidateQueries({ queryKey: ["purchase-orders", id] });
    },
  });
}

/** W-1477 S2b: cancel a DRAFT or SENT PO with nothing received and no live bill (the server says why if not). */
export function useCancelPO() {
  const qc = useQueryClient();
  return useMutation<PurchaseOrder, Error, string>({
    mutationFn: (id) =>
      apiClient.post(`/inventory/purchase-orders/${id}/cancel`).then((r) => r.data),
    onSuccess: (_, id) => {
      qc.invalidateQueries({ queryKey: ["purchase-orders"] });
      qc.invalidateQueries({ queryKey: ["purchase-orders", id] });
    },
  });
}

/** W-1477 S3b: the PO's PDF (any status) as a signed URL that opens without a sign-in. */
export function usePurchaseOrderPdf() {
  return useMutation<string, Error, string>({
    mutationFn: (id) =>
      apiClient
        .get<PurchaseOrderPdfResponse>(`/inventory/purchase-orders/${id}/pdf`)
        .then((r) => r.data.url),
  });
}

export function useClosePO() {
  const qc = useQueryClient();
  return useMutation<PurchaseOrder, Error, string>({
    mutationFn: (id) =>
      apiClient.post(`/inventory/purchase-orders/${id}/close`).then((r) => r.data),
    onSuccess: (_, id) => {
      qc.invalidateQueries({ queryKey: ["purchase-orders"] });
      qc.invalidateQueries({ queryKey: ["inventory", "stock-position"] });
      qc.invalidateQueries({ queryKey: ["purchase-orders", id] });
    },
  });
}
