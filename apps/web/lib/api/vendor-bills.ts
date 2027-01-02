import type { DisplayProductLike } from "@/lib/product-display";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "../api-client";
import { isSavedTry, targetKeys, postWithKey, type CreateKeys } from "../create-key";
import { auditHistoryKey } from "./audit";
import type { AnyPaymentMethod, SelectablePaymentMethod } from "../payment-methods";
import { API_ERROR_CODES } from "@routeflow/types";
import { codedToastCopy } from "../generic-toast-copy";
import { outcomeUnknown } from "../credit-note-error-copy";
import type {
  CheckVendorBillDuplicateDto,
  DuplicateVendorBillError,
  DuplicateVendorBillInfo,
  PriorScanSummary,
  PurchaseOrderReconciliation,
  SameLinesBill,
  UnlinkedItemsError,
  VendorBillStatus,
} from "@routeflow/types";
/**
 * Close-out review (2026-09-05): was a hand-typed local union missing
 * `"OVERDUE"` — now imported from `@routeflow/types`, pinned to the schema by
 * `enum-parity.spec.ts` (see mobile's `apps/mobile/lib/api/vendor-bills.ts`,
 * L-072, for the same fix applied there in wave E).
 */
export type {
  CheckVendorBillDuplicateDto,
  DuplicateVendorBillError,
  DuplicateVendorBillInfo,
  PriorScanSummary,
  SameLinesBill,
  UnlinkedItemsError,
  VendorBillStatus,
} from "@routeflow/types";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface VendorBillItem {
  id: string;
  productId?: string;
  product?: DisplayProductLike & { id: string; sku?: string; unit?: string };
  description: string;
  qty: number;
  unitCost: number;
  total?: number;
  /** Supplier's item code as printed on the line. */
  sku?: string | null;
  /** Units per box/case — when set (>1) `unitCost` is the CASE cost. */
  packSize?: number | null;
  lineTotal?: number | null;
  /** The line states its own unit (a lot); never read `packSize` as the catalog box. */
  unitLabel?: string | null;
  familyProductId?: string | null;
  familyGroupId?: string | null;
  /** Cumulative quantity received so far (bill denomination). Null on bills
   *  received before per-line tracking — those were fully received. */
  qtyReceived?: number | string | null;
}

export interface VendorBillPayment {
  id: string;
  amount: number;
  /** Display type — BillPayment.method is the full Prisma `PaymentMethod` enum. */
  method: AnyPaymentMethod;
  reference?: string;
  notes?: string;
  /** Set only on a draw of on-account supplier credit (a CREDIT_NOTE row); cash payments leave it null. */
  supplierCreditId?: string | null;
  /** The date the money went out (the credit created by "Move to supplier credit" carries it). */
  paidAt?: string;
  createdAt: string;
  /** W-3629: it can be edited or removed on this bill. Not a credit draw, and not one payment over several bills. */
  correctable?: boolean;
}

/** B288: a payment the bill page offers "Move to supplier credit" for — cash, not a credit draw. */
export function isMovableBillPayment(p: Pick<VendorBillPayment, "method" | "supplierCreditId">) {
  return p.method !== "CREDIT_NOTE" && !p.supplierCreditId;
}

export interface VendorBill {
  id: string;
  /** W-3320: put back to draft and not received since: its goods are out of stock. */
  takenOutOfStock?: boolean;
  looksLike?: Pick<VendorBill, "id" | "billNumber" | "billDate" | "totalOwed"> & {
    costsDiffer?: boolean;
  }; // W-3053
  billNumber: string;
  supplierId: string;
  supplier?: { id: string; name: string; contactName?: string; address?: string };
  purchaseOrderId?: string;
  purchaseOrder?: { id: string; poNumber: string; status?: string };
  status: VendorBillStatus;
  billDate?: string;
  dueDate?: string;
  /** Net-terms label as entered on the bill ("Net 30", "Due on Receipt", …).
   *  Persisted verbatim — the server never derives dueDate from it. */
  termsLabel?: string;
  /** The number printed on the supplier's invoice (normalized: uppercase, no spaces). */
  supplierInvoiceNumber?: string | null;
  receivedDate?: string;
  totalOwed: number;
  totalPaid: number;
  notes?: string;
  items?: VendorBillItem[];
  payments?: VendorBillPayment[];
  createdAt: string;
  updatedAt: string;
}

export interface ProductMapping {
  id: string;
  supplierName: string;
  rawDescription: string;
  productId: string | null;
  product?: { id: string; name: string; sku?: string; unit?: string } | null;
}

interface PaginatedResponse<T> {
  data: T[];
  meta: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
    /** DRAFT bills with no items or unlinked items — receiving them won't update costs */
    needsMappingCount?: number;
  };
}

/** Extract the UNLINKED_ITEMS payload from an axios error, if that's what it is. */
export function getUnlinkedItemsError(error: unknown): UnlinkedItemsError | null {
  const data = (error as { response?: { data?: { code?: string } } })?.response?.data;
  return data?.code === API_ERROR_CODES.UNLINKED_ITEMS ? (data as UnlinkedItemsError) : null;
}

/** One line the API's PACK_SIZE_UNKNOWN gate flagged (B743; mirrors pack-size-gate.ts). */
export interface PackSizeUnknownLine {
  id: string | null;
  lineIndex: number;
  description: string;
  productId: string;
  productName: string;
  qty: number;
  unitCost: number;
  /** The product's own known pack, for display only; 0 = none known. */
  productPack: number;
}
export interface PackSizeUnknownError {
  code: typeof API_ERROR_CODES.PACK_SIZE_UNKNOWN;
  message: string;
  packSizeUnknownItems: PackSizeUnknownLine[];
}

/** B743: extract the PACK_SIZE_UNKNOWN payload from an axios error, if that's what it is. */
export function getPackSizeUnknownError(error: unknown): PackSizeUnknownError | null {
  const data = (error as { response?: { data?: { code?: string } } })?.response?.data;
  return data?.code === API_ERROR_CODES.PACK_SIZE_UNKNOWN ? (data as PackSizeUnknownError) : null;
}

/** Extract the DUPLICATE_VENDOR_BILL payload from an axios error, if that's what it is. */
export function getDuplicateVendorBillError(error: unknown): DuplicateVendorBillError | null {
  const data = (error as { response?: { data?: { code?: string } } })?.response?.data;
  return data?.code === API_ERROR_CODES.DUPLICATE_VENDOR_BILL
    ? (data as DuplicateVendorBillError)
    : null;
}

/** Lifecycle of an archived scan. DISCARDED is filtered out server-side, so a
 *  re-upload never reports one. */
export type InvoiceScanStatus = "SCANNED" | "POSTED" | "DISCARDED" | "DUPLICATE";

/**
 * What `POST /vendor-bills/scan-invoice` returns on top of the extraction
 * itself. Kept beside the vendor-bill types rather than folded into ScanResult
 * because these fields describe the archive, not the document: `scanId` has to
 * travel back on the create so the bill and the scan it came from are linked.
 */
export interface ScanArchive {
  scanId?: string | null;
  priorScan?: PriorScanSummary | null;
  /** W-3070: absent from an older server. */
  sameLinesBills?: SameLinesBill[];
}

// ─── Queries ──────────────────────────────────────────────────────────────────

export function useVendorBills(
  params?: {
    status?: string;
    supplierId?: string;
    dateFrom?: string;
    dateTo?: string;
    search?: string;
    page?: number;
    limit?: number;
    needsMapping?: boolean;
  },
  opts?: { enabled?: boolean },
) {
  return useQuery<PaginatedResponse<VendorBill>>({
    queryKey: ["vendor-bills", params],
    queryFn: () => apiClient.get("/vendor-bills", { params }).then((r) => r.data),
    enabled: opts?.enabled ?? true,
  });
}

export function useVendorBill(id: string) {
  return useQuery<VendorBill>({
    queryKey: ["vendor-bills", id],
    queryFn: () => apiClient.get(`/vendor-bills/${id}`).then((r) => r.data),
    enabled: !!id,
  });
}

/** W-1477: ordered / received / billed per PO line (FINANCE; a 403 means "show nothing", so no retry).
 *  The key starts with "vendor-bills", so every bill hook that invalidates ["vendor-bills"] (create, update,
 *  void, receive, revert, delete) refreshes it already; the PO receive/edit hooks name it explicitly. */
export function usePoReconciliation(poId: string, opts?: { enabled?: boolean }) {
  return useQuery<PurchaseOrderReconciliation>({
    queryKey: ["vendor-bills", "po-reconciliation", poId],
    queryFn: () => apiClient.get(`/vendor-bills/po-reconciliation/${poId}`).then((r) => r.data),
    enabled: !!poId && (opts?.enabled ?? true),
    retry: false,
  });
}

export function useProductMappings(supplierName: string) {
  return useQuery<ProductMapping[]>({
    queryKey: ["product-mappings", supplierName],
    queryFn: () =>
      apiClient
        .get("/vendor-bills/product-mappings", { params: { supplierName } })
        .then((r) => r.data),
    enabled: !!supplierName,
  });
}

// ─── Mutations ────────────────────────────────────────────────────────────────

export interface CreateVendorBillItem {
  /** Edit only: the stored line this row is, so the server pairs rows by id. */
  id?: string;
  productId?: string;
  description: string;
  qty: number;
  unitCost: number;
  /** Supplier's item code as printed on the line — what matches this line to a
   *  product on the next scan from the same supplier. */
  sku?: string;
  /** Units per box/case, only when the line explicitly printed one. */
  packSize?: number;
  /** Create only: the cost a last price took the place of; the same-lines check reads it (W-3053). */
  fillCost?: number;
  /** Create only: the line states its own unit (a lot, "5 Boxes + 2 Pieces"). */
  unitLabel?: string;
  /** Line amount as printed. Evidence from the document, not derived from
   *  qty × unitCost — an operator correction leaves it standing. */
  lineTotal?: number;
}

export interface CreateVendorBillDto {
  supplierId: string;
  purchaseOrderId?: string;
  /** Scan flow: raise a draft PO from the bill's own lines and link it (never together with purchaseOrderId). */
  createPurchaseOrder?: boolean;
  billDate: string;
  dueDate: string;
  /** Net-terms label as entered on the bill, prefillable from Supplier.defaultTerms.
   *  Persisted verbatim — the client computes dueDate = billDate + days. */
  termsLabel?: string;
  items: CreateVendorBillItem[];
  notes?: string;
  /** Sales tax on the supplier invoice — folded into totalOwed server-side. */
  taxAmount?: number;
  /** Pre-tax total as printed. Stored only; totalOwed still comes from the lines. */
  subtotal?: number;
  /** The scan this bill was keyed from — marks that scan POSTED and links the two. */
  scanId?: string;
  /** The supplier's own invoice number — normalized and stored server-side. */
  supplierInvoiceNumber?: string;
  /** Operator override: record the bill even though it matches an existing one. */
  allowDuplicate?: boolean;
}

export function useCreateVendorBill() {
  const qc = useQueryClient();
  // `keys` is the caller's W-3004 holder; it is never sent in the body. `replayed`: an earlier try had saved it.
  return useMutation<
    VendorBill & { replayed?: boolean },
    Error,
    CreateVendorBillDto & { keys: CreateKeys }
  >({
    meta: { localErrorToast: isSavedTry },
    mutationFn: ({ keys, ...dto }) => postWithKey("/vendor-bills", dto, keys),
    onSuccess: (_bill, { createPurchaseOrder }) => {
      // Not awaited: the window closes without waiting for the orders.
      if (createPurchaseOrder) void qc.invalidateQueries({ queryKey: ["inventory"] });
      return qc.invalidateQueries({ queryKey: ["vendor-bills"] });
    },
  });
}

/**
 * Read-only pre-flight of the guard `POST /vendor-bills` enforces, so a client
 * can warn before the operator commits. Needs either the supplier invoice
 * number, or supplier + bill date together; anything less returns no match.
 */
export function useCheckVendorBillDuplicate() {
  return useMutation<
    { duplicate: DuplicateVendorBillInfo | null },
    Error,
    CheckVendorBillDuplicateDto
  >({
    mutationFn: (dto) => apiClient.post("/vendor-bills/check-duplicate", dto).then((r) => r.data),
  });
}

export interface UpdateVendorBillDto {
  id: string;
  supplierId?: string;
  billDate?: string;
  /** Empty string clears any of these four; a received or paid bill accepts only them. */
  dueDate?: string;
  termsLabel?: string;
  notes?: string;
  supplierInvoiceNumber?: string;
  /** Operator override after a duplicate 409. */
  allowDuplicate?: boolean;
  items?: CreateVendorBillItem[];
}

export function useUpdateVendorBill() {
  const qc = useQueryClient();
  return useMutation<VendorBill, Error, UpdateVendorBillDto>({
    mutationFn: ({ id, ...data }) =>
      apiClient.patch(`/vendor-bills/${id}`, data).then((r) => r.data),
    onSettled: (_data, _err, { id }) => {
      qc.invalidateQueries({ queryKey: ["vendor-bills"] });
      qc.invalidateQueries({ queryKey: ["vendor-bills", id] });
      qc.invalidateQueries({ queryKey: auditHistoryKey("VendorBill", id) });
    },
  });
}

/** One line of a partial receive: how much arrived, in the line's own
 *  denomination (cases when packSize > 1). Omit `items` to receive everything
 *  still outstanding. */
export interface ReceiveVendorBillLine {
  itemId: string;
  qty: number;
}

/** B562: a received line whose product's stock ledger has a gap (order sales/
 *  edits write no StockMovement) — the line's quantity was still received,
 *  but its cost-replay was skipped rather than risk a sales-blind average.
 *  Same per-line shape as RecomputeCostsResult's `gapsDetected`. */
export interface VendorBillReceiveGap {
  productId: string;
  name: string;
  stockDrift: number;
  /** SA-808b (void only): pieces adjusted today because the bill had no receipt record for them. */
  noReceiptQty?: number;
  /** SA-808b (void only): pieces on bill lots the void could not identify and left standing. */
  lotsLeft?: number;
}

/** The warning toast for a stock write whose product cost history could not be recomputed. */
export function costHistoryGapToast(
  gaps: VendorBillReceiveGap[] | undefined,
  action: "received" | "voided",
): { title: string; description: string; variant: "warning" } | null {
  // A shortfall or a lot left standing is reported by voidSuccessToast; this one is the replay's.
  const costGaps = (gaps ?? []).filter(
    (g) => !(g.noReceiptQty && g.noReceiptQty > 0) && !(g.lotsLeft && g.lotsLeft > 0),
  );
  if (costGaps.length === 0) return null;
  const names = [...new Set(costGaps.map((g) => g.name))];
  const isPlural = names.length > 1;
  const its = isPlural ? "their" : "its";
  return {
    title: `${action === "received" ? "Received" : "Voided"} — cost history not recomputed`,
    description: `${names.join(", ")} — ${
      action === "received" ? "received and costed normally" : "voided and reversed normally"
    }, but ${its} stock records don't fully explain the quantity on hand (this usually happens after past sales), so ${its} historical cost snapshots weren't recalculated. Ask an admin to look into ${
      isPlural ? "these products" : "this product"
    }.`,
    variant: "warning",
  };
}

const andList = (parts: string[]) =>
  parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0];

/**
 * SA-808b: the success toast for a void. When some stock had no receipt record the void adjusted it
 * today, and says so: "Voided. 3 Widget had no receipt record and were adjusted today." Bill lots
 * the void could not identify were left standing; the description says so.
 */
export function voidSuccessToast(
  billNumber: string,
  gaps: VendorBillReceiveGap[] | undefined,
): { title: string; description?: string; variant: "info" } {
  const missing = (gaps ?? []).filter((g) => g.noReceiptQty && g.noReceiptQty > 0);
  const lotNote = (gaps ?? []).some((g) => g.lotsLeft && g.lotsLeft > 0)
    ? "Some stock batches for this bill were left unchanged and are listed in the activity log."
    : undefined;
  if (missing.length === 0) {
    return {
      title: "Bill voided",
      description: lotNote ?? `Bill ${billNumber} has been voided.`,
      variant: "info",
    };
  }
  const list = andList(missing.map((g) => `${g.noReceiptQty} ${g.name}`));
  return {
    title: `Voided. ${list} had no receipt record and were adjusted today.`,
    ...(lotNote ? { description: lotNote } : {}),
    variant: "info",
  };
}

/**
 * The error toast for a refused void. FIXED copy chosen by the server's `code` (B986: the UI never renders
 * `response.data.message`). Two refusals are known: the excess INVENTORY_LEDGER_GAP (SA-808c: the stock records
 * show more received than the bill; flagged for a repair; keyed on the structured `ledgerExcess` field, since a
 * revert's shortfall gap shares the code and tells the user to void) and STOCK_DATE_IN_FILED_PERIOD (the void
 * dates its reversal through documentStockDate; today is in a filed period). Names come from structured fields.
 */
export function voidFailureToast(err: unknown): {
  title: string;
  description: string;
  variant: "error";
} {
  const data = (
    err as {
      response?: {
        data?: {
          code?: unknown;
          name?: unknown;
          period?: unknown;
          filedFor?: unknown;
          ledgerExcess?: unknown;
        };
      };
    } | null
  )?.response?.data;
  let description: string;
  if (data?.code === API_ERROR_CODES.INVENTORY_LEDGER_GAP && data.ledgerExcess) {
    const who = typeof data.name === "string" && data.name ? data.name : "This product";
    description = `${who}'s stock records show more received than this bill, so it can't be voided here. We've flagged it for a repair.`;
  } else if (data?.code === API_ERROR_CODES.STOCK_DATE_IN_FILED_PERIOD) {
    const period = typeof data.period === "string" && data.period ? data.period : "This period";
    // W-755: WHAT is filed, when the api names it.
    const what =
      typeof data.filedFor === "string" && data.filedFor
        ? `${data.filedFor}, a product on this bill`
        : "a product on this bill";
    description = `${period} is already filed for ${what}, so it can't be voided today. Ask an admin before voiding it.`;
  } else {
    description = codedToastCopy(err) ?? "Please try again.";
  }
  return { title: "Failed to void bill", description, variant: "error" };
}

/** W-2018: nothing was left to receive. */
export const isAlreadyReceived = (err: unknown) =>
  (err as { response?: { data?: { code?: string } } })?.response?.data?.code ===
  API_ERROR_CODES.VENDOR_BILL_ALREADY_RECEIVED;

/** The scan window's note for a bill it created and then could not (or may not have) received. */
export const receiveFailureNote = (err: unknown) =>
  outcomeUnknown(err)
    ? "Supplier bill created (we don't know if its goods were received: open the bill and check before you receive)"
    : "Supplier bill created in Draft (could not auto-receive, open the bill and click Receive to update stock)";

/** `quiet`: the caller tells every failure itself, also after it is left. */
export function useReceiveVendorBill(quiet = false) {
  const qc = useQueryClient();
  const reread = (id: string) =>
    [["vendor-bills"], ["vendor-bills", id], ["inventory"], ["products"]].forEach(
      (queryKey) => void qc.invalidateQueries({ queryKey }),
    );
  return useMutation<
    VendorBill & { gapsDetected: VendorBillReceiveGap[]; replayed?: true },
    Error,
    {
      id: string;
      acknowledgeUnlinked?: boolean;
      /** B743: sent ONLY after the operator explicitly chose "Receive as loose pieces". */
      acknowledgePackSizeUnknown?: boolean;
      items?: ReceiveVendorBillLine[];
    }
  >({
    mutationFn: ({ id, acknowledgeUnlinked, acknowledgePackSizeUnknown, items }) =>
      postWithKey<VendorBill & { gapsDetected: VendorBillReceiveGap[]; replayed?: true }>(
        `/vendor-bills/${id}/receive`,
        {
          ...(acknowledgeUnlinked ? { acknowledgeUnlinked } : {}),
          ...(acknowledgePackSizeUnknown ? { acknowledgePackSizeUnknown } : {}),
          ...(items ? { items } : {}),
        },
        targetKeys(`receive:${id}`),
      ),
    meta: { localErrorToast: quiet }, // the bill page and the scan window word it
    // W-2018: a lost answer keeps the window as typed, so the same press sends the same delivery; any answer re-reads.
    onSuccess: (answer, { id }) => {
      // "Already received": the page takes its counts from the answer, also when the re-read hangs or fails.
      if (answer.replayed)
        qc.setQueryData<VendorBill>(
          ["vendor-bills", id],
          (old) =>
            old && {
              ...old,
              status: answer.status,
              receivedDate: answer.receivedDate,
              items: old.items?.map((i) => ({
                ...i,
                qtyReceived: answer.items?.find((a) => a.id === i.id)?.qtyReceived,
              })),
            },
        );
      reread(id);
    },
    onSettled: (_, err, { id }) => {
      if (err && !outcomeUnknown(err)) reread(id);
    },
  });
}

export function useRevertVendorBillToDraft() {
  const qc = useQueryClient();
  return useMutation<VendorBill, Error, string>({
    meta: { localErrorToast: true }, // its one caller words the error
    mutationFn: (id) => apiClient.post(`/vendor-bills/${id}/revert-to-draft`).then((r) => r.data),
    onSuccess: (_, id) => {
      qc.invalidateQueries({ queryKey: ["vendor-bills"] });
      qc.invalidateQueries({ queryKey: ["vendor-bills", id] });
      qc.invalidateQueries({ queryKey: auditHistoryKey("VendorBill", id) }); // W-1504 PR1: History shows the write
      // #1528 (B86): the server restocks / un-stocks here — refresh the stock views too.
      qc.invalidateQueries({ queryKey: ["products"] });
      qc.invalidateQueries({ queryKey: ["inventory"] });
    },
  });
}

export function useVoidVendorBill() {
  const qc = useQueryClient();
  // gapsDetected is additive (B846 sibling): products whose cost history the void could not replay.
  return useMutation<
    VendorBill & { gapsDetected?: VendorBillReceiveGap[] },
    Error,
    { id: string; reason?: string }
  >({
    // W-1504 PR-8a: the reason rides along when typed; with none the call is the old bodyless one.
    mutationFn: ({ id, reason }) =>
      (reason
        ? apiClient.post(`/vendor-bills/${id}/void`, { reason })
        : apiClient.post(`/vendor-bills/${id}/void`)
      ).then((r) => r.data),
    // The bill page toasts a refused void itself (voidFailureToast): one toast, not that plus the app-wide one.
    meta: { localErrorToast: true },
    onSuccess: (_, { id }) => {
      qc.invalidateQueries({ queryKey: ["vendor-bills"] });
      qc.invalidateQueries({ queryKey: ["vendor-bills", id] });
      qc.invalidateQueries({ queryKey: auditHistoryKey("VendorBill", id) }); // W-1504 PR1: History shows the write
      // #1528 (B86): the server restocks / un-stocks here — refresh the stock views too.
      qc.invalidateQueries({ queryKey: ["products"] });
      qc.invalidateQueries({ queryKey: ["inventory"] });
    },
  });
}

export interface RecordVendorBillPaymentDto {
  id: string;
  amount: number;
  method: SelectablePaymentMethod;
  reference?: string;
  notes?: string;
}

export function useRecordVendorBillPayment() {
  const qc = useQueryClient();
  return useMutation<VendorBill & { replayed?: true }, Error, RecordVendorBillPaymentDto>({
    mutationFn: ({ id, ...data }) =>
      postWithKey<VendorBill & { replayed?: true }>(
        `/vendor-bills/${id}/payments`,
        data,
        targetKeys(`bill:${id}`),
      ),
    meta: { localErrorToast: true }, // the bill page toasts it
    // W-3005: also after a failure, so a lost answer re-reads what was saved.
    onSettled: (_, __, { id }) => {
      qc.invalidateQueries({ queryKey: ["vendor-bills"] });
      qc.invalidateQueries({ queryKey: ["vendor-bills", id] });
      qc.invalidateQueries({ queryKey: auditHistoryKey("VendorBill", id) }); // W-1504 PR1: History shows the write
    },
  });
}

/**
 * B288 (SA-814 R5-3): the exit for a refused void / revert / delete (409 BILL_HAS_PAYMENTS) — holds one cash payment
 * as a supplier credit dated at the payment. The bill page toasts a refusal itself (`codedToastCopy`).
 */
export function useMoveVendorBillPaymentToCredit() {
  const qc = useQueryClient();
  return useMutation<{ bill: VendorBill }, Error, { billId: string; paymentId: string }>({
    mutationFn: ({ billId, paymentId }) =>
      apiClient
        .post(`/vendor-bills/${billId}/payments/${paymentId}/move-to-credit`)
        .then((r) => r.data),
    meta: { localErrorToast: true },
    onSuccess: (_, { billId }) => {
      qc.invalidateQueries({ queryKey: ["vendor-bills"] });
      qc.invalidateQueries({ queryKey: ["vendor-bills", billId] });
      qc.invalidateQueries({ queryKey: auditHistoryKey("VendorBill", billId) }); // W-1504 PR1: History shows the write
      // The statement lives at ["suppliers", supplierId, "statement"] and the supplier's credit balance
      // under the same prefix; the mutation does not know the supplierId, so invalidate the prefix.
      qc.invalidateQueries({ queryKey: ["suppliers"] });
    },
  });
}

/** W-3629: what a payment is, or would be at `amount` (0: removed): on this bill, as credit, and owed again on others. */
export interface BillPaymentImpact {
  /** The payment as it is stored now. */
  payment: Pick<VendorBillPayment, "method" | "paidAt" | "reference" | "notes">;
  total: number;
  /** What is left of this payment's credit after the save; the part that paid other bills is not in it. */
  creditLeft: number;
  /** What this bill owes after the save; null when it is void. */
  owes: number | null;
  backOn: { billId: string; billNumber: string; amount: number }[];
  needsSupplier: boolean;
}

export function useBillPaymentImpact(
  billId: string,
  paymentId: string,
  amount?: number,
  enabled = true,
) {
  return useQuery<BillPaymentImpact>({
    queryKey: ["bill-payment-impact", billId, paymentId, amount],
    queryFn: () =>
      apiClient
        .get(`/vendor-bills/${billId}/payments/${paymentId}/impact`, { params: { amount } })
        .then((r) => r.data),
    enabled,
    // never an answer from before another save
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: true,
  });
}

/** W-3629: a payment typed wrong is changed; `body` null removes it. The window toasts a refusal itself. */
export function useCorrectVendorBillPayment() {
  const qc = useQueryClient();
  return useMutation<
    { bill: VendorBill },
    Error,
    { billId: string; paymentId: string; body: object | null }
  >({
    mutationFn: ({ billId, paymentId, body }) => {
      const url = `/vendor-bills/${billId}/payments/${paymentId}`;
      return (body ? apiClient.patch(url, body) : apiClient.delete(url)).then((r) => r.data);
    },
    meta: { localErrorToast: true },
    // Also after a failure, so a lost answer re-reads what was saved. Other bills and an expense may have changed too.
    onSettled: (_saved, err) => {
      for (const key of [
        "vendor-bills",
        "audit-history",
        "suppliers",
        "expenses",
        "finance-dashboard",
        ...(err ? ["bill-payment-impact"] : []),
      ])
        qc.invalidateQueries({ queryKey: [key] });
    },
  });
}

export function useDeleteVendorBill() {
  const qc = useQueryClient();
  return useMutation<{ success: boolean }, Error, string>({
    mutationFn: (id) => apiClient.delete(`/vendor-bills/${id}`).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["vendor-bills"] }),
  });
}

export function useBulkDeleteVendorBills() {
  const qc = useQueryClient();
  return useMutation<
    {
      deleted: number;
      skipped: Array<{ id: string; billNumber: string; code?: string; status?: string }>;
    },
    Error,
    string[]
  >({
    mutationFn: (ids) => apiClient.delete("/vendor-bills", { data: { ids } }).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["vendor-bills"] }),
  });
}

export interface SaveProductMappingDto {
  supplierName: string;
  rawDescription: string;
  productId: string | null;
}

export function useSaveProductMapping() {
  const qc = useQueryClient();
  return useMutation<ProductMapping, Error, SaveProductMappingDto>({
    mutationFn: (dto) => apiClient.post("/vendor-bills/product-mappings", dto).then((r) => r.data),
    onSuccess: (_, { supplierName }) => {
      qc.invalidateQueries({ queryKey: ["product-mappings", supplierName] });
    },
  });
}
