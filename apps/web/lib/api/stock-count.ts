import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "../api-client";
import type {
  CommitStockCountPayload,
  CommitStockCountResponse,
  CommitStockCountSessionResponse,
  StockCountCommitProgress,
  StockCountProgressResponse,
} from "@routeflow/types";
export type {
  CommitStockCountPayload,
  CommitStockCountResponse,
  CommitStockCountSessionResponse,
} from "@routeflow/types";

// ─── Shared types ───────────────────────────────────────────────────────────

export type StockCountMode = "REPLACE" | "ADD";
export type StockCountStatus = "OPEN" | "REVIEW" | "COMMITTED" | "DISCARDED";

// ─── Legacy one-shot commit (`/inventory/stock-count/commit`) — UNCHANGED ───
// Kept exactly as it was: a client-generated sessionId, commit-in-one-shot.
// The durable PR-C session below is additive and does not touch this path.

export interface CommitStockCountItem {
  productId: string;
  quantity: number;
  mode: StockCountMode;
}

export function useCommitStockCount() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: CommitStockCountPayload) =>
      apiClient
        .post<CommitStockCountResponse>("/inventory/stock-count/commit", data)
        .then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["inventory"] });
      qc.invalidateQueries({ queryKey: ["products"] });
    },
  });
}

// ─── Durable stock-count sessions (PR-C) ─────────────────────────────────────
// A count now lives on the server: it can be paused and resumed from another
// device, carries per-line attribution, and leaves a readable history. The
// one-shot endpoint above is untouched.

/** A row from the local scan/review table — the client's live mirror of a
 *  `StockCountLine`, kept in sync via the autosave queue in `StockCountTab`. */
export interface StockCountLocalRow {
  productId: string;
  name: string;
  sku?: string | null;
  unit: string;
  /** Live current stock, for display only. */
  currentStock: number;
  /** On-hand snapshotted the moment this line was first counted — what the
   *  review screen's variance compares against. Frozen server-side. */
  expectedQty: number;
  /** The running counted total, in base units. */
  countedQty: number;
  mode: StockCountMode;
  /** Optional per-line cost correction (4dp). Set ⇒ commit also writes the
   *  audited COST_BASIS movement for this product. */
  unitCostOverride?: number | null;
  /** W-3821: a cost is stored on the line but this person may not see it. */
  unitCostSet?: boolean;
  /** Live average cost — the $ variance basis ("at current avg cost"). */
  averageCost?: number | null;
  countedById: string;
  updatedAt: string;
  /** The server `StockCountLine.id`, once known (absent until first synced). */
  lineId?: string;
}

export interface StockCountSessionRef {
  id: string;
  name?: string | null;
  startedAt: string;
  startedById: string;
}

export interface StockCountUserRef {
  id: string;
  username: string;
}

export interface StockCountSessionSummary {
  id: string;
  name?: string | null;
  status: StockCountStatus;
  startedById: string;
  startedAt: string;
  committedAt?: string | null;
  committedById?: string | null;
  discardedAt?: string | null;
  notes?: string | null;
  movementReference?: string | null;
  amendsSessionId?: string | null;
  /** SA-999: the lines the batched seed will write; null/absent = a legacy count. See `stockCountSeedState`. */
  seedPlannedLines?: number | null;
  /** SA-999: set when the seed finished; null beside `seedPlannedLines` = still being prepared. */
  seedCompletedAt?: string | null;
  startedBy?: StockCountUserRef | null;
  committedBy?: StockCountUserRef | null;
  _count?: { lines: number };
  /** Server-computed net variance $ for this session (list rows don't carry
   *  `lines`, so this is the ONLY source for it there) — same delta rule as
   *  commit (REPLACE = counted − expected, ADD = counted) valued at each
   *  product's current `averageCost` via the server's `roundMoney`. Always
   *  prefer this over any client recomputation so web/mobile never drift.
   *  Null for a person without cost rights. */
  netVarianceMoney: number | null;
}

export interface StockCountLineProduct {
  id: string;
  name: string;
  /** SA-1216: the family variant's own label and its family, so the line reads "<Family> - <Variant>". */
  variantName?: string | null;
  parentProductId?: string | null;
  parent?: { name: string } | null;
  sku?: string | null;
  unit: string;
  unitsPerBox?: number | null;
  currentStock: number | string;
  averageCost?: number | string | null;
}

export interface StockCountLine {
  id: string;
  productId: string;
  mode: StockCountMode;
  countedQty: number | string;
  boxes?: number | null;
  pieces?: number | null;
  expectedQty: number | string;
  unitCostOverride?: number | string | null;
  /** Sent only when the figure is withheld: is a cost stored on this line? */
  unitCostSet?: boolean;
  countedById: string;
  updatedAt: string;
  product: StockCountLineProduct;
}

export interface StockCountSessionDetail extends StockCountSessionSummary {
  lines: StockCountLine[];
  /** False when the costs are withheld from this person (`costHidden`). */
  costVisible?: boolean;
  /** SA-767 L-2.4 D: how far an UNFINISHED commit got (some movement exists, not COMMITTED); null otherwise. */
  commit?: StockCountCommitProgress | null;
}

export interface StartStockCountResponse extends StockCountSessionSummary {
  otherOpenSessions: StockCountSessionRef[];
}

export interface StockCountSessionListResponse {
  data: StockCountSessionSummary[];
  meta: { total: number; page: number; limit: number; totalPages: number };
}

export function useStockCountSessions(params?: {
  status?: StockCountStatus;
  page?: number;
  limit?: number;
}) {
  return useQuery({
    queryKey: ["inventory", "stockCountSessions", params],
    queryFn: () =>
      apiClient
        .get<StockCountSessionListResponse>("/inventory/stock-counts", { params })
        .then((r) => r.data),
  });
}

/** `pollMs`: refetch the session on this interval (the "Saving count… N of M" read while a commit runs). */
export function useStockCountSession(
  id: string | null | undefined,
  opts?: { pollMs?: number | false },
) {
  return useQuery({
    queryKey: ["inventory", "stockCountSession", id],
    queryFn: () =>
      apiClient.get<StockCountSessionDetail>(`/inventory/stock-counts/${id}`).then((r) => r.data),
    enabled: !!id,
    refetchInterval: opts?.pollMs || false,
  });
}

/**
 * SA-999: the pure-read poll behind "Preparing count… N of M" (`GET stock-counts/:id/progress`, a few hundred
 * bytes; the session detail is about 1 MB at 3.4k lines). Reads only while `pollMs` is set.
 */
export function useStockCountProgress(
  id: string | null | undefined,
  opts?: { pollMs?: number | false },
) {
  return useQuery({
    queryKey: ["inventory", "stockCountProgress", id],
    queryFn: () =>
      apiClient
        .get<StockCountProgressResponse>(`/inventory/stock-counts/${id}/progress`)
        .then((r) => r.data),
    enabled: !!id && !!opts?.pollMs,
    refetchInterval: opts?.pollMs || false,
  });
}

export function useStartStockCount() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (dto: { name?: string; amendsSessionId?: string }) =>
      apiClient.post<StartStockCountResponse>("/inventory/stock-counts", dto).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["inventory", "stockCountSessions"] }),
  });
}

export interface UpsertStockCountLineInput {
  productId: string;
  countedQty?: number;
  boxes?: number;
  pieces?: number;
  /** true = additive (the live scan path); absent/false = the running total
   *  (review-screen edits). Increment is deliberately NOT idempotent. */
  increment?: boolean;
  mode?: StockCountMode;
  /** Only when this person typed in the cost field; `null` goes with `clearUnitCost`. */
  unitCostOverride?: number | null;
  clearUnitCost?: boolean;
}

/** Autosave one counted line. Deliberately does NOT invalidate the session
 *  detail query on success — the caller's local state is authoritative while
 *  a count is in progress, and a background refetch here would clobber
 *  in-flight edits. The caller merges the returned row itself. */
export function useUpsertStockCountLine() {
  return useMutation({
    mutationFn: ({ sessionId, ...dto }: { sessionId: string } & UpsertStockCountLineInput) =>
      apiClient
        .put<StockCountLine>(`/inventory/stock-counts/${sessionId}/lines`, dto)
        .then((r) => r.data),
  });
}

export function useRemoveStockCountLine() {
  return useMutation({
    mutationFn: ({ sessionId, productId }: { sessionId: string; productId: string }) =>
      apiClient
        .delete(`/inventory/stock-counts/${sessionId}/lines/${productId}`)
        .then((r) => r.data as { removed: boolean }),
  });
}

export function useCommitStockCountSession() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      sessionId,
      ...dto
    }: {
      sessionId: string;
      notes?: string;
      effectiveDate?: string;
      /** SA-767 L-2.4 C: skip lines whose product can never be counted; only for a partly saved count. */
      finishWithSkips?: boolean;
    }) =>
      apiClient
        .post<CommitStockCountSessionResponse>(`/inventory/stock-counts/${sessionId}/commit`, dto)
        .then((r) => r.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["inventory"] });
      qc.invalidateQueries({ queryKey: ["products"] });
    },
    // A failed commit may have saved part of the count: re-read `commit` so the screen can say so.
    onError: (_e, { sessionId }) =>
      qc.invalidateQueries({ queryKey: ["inventory", "stockCountSession", sessionId] }),
  });
}

export function useDiscardStockCountSession() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (sessionId: string) =>
      apiClient.post(`/inventory/stock-counts/${sessionId}/discard`).then((r) => r.data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["inventory", "stockCountSessions"] }),
  });
}

// ─── Pure helpers (shared by StockCountTab + the review/history screens) ────

/** REPLACE = "on-hand IS this"; ADD = "add this to on-hand" — mirrors the
 *  server's `applyStockCountItemsInTx`. */
export function computeCountedAfter(row: {
  mode: StockCountMode;
  countedQty: number;
  expectedQty: number;
}): number {
  return row.mode === "REPLACE" ? row.countedQty : row.expectedQty + row.countedQty;
}

export function computeQtyVariance(row: {
  mode: StockCountMode;
  countedQty: number;
  expectedQty: number;
}): number {
  return computeCountedAfter(row) - row.expectedQty;
}

/** Biggest amount first; without the costs every amount is 0, so the size of the quantity change decides. */
export const byVarianceSize = (
  a: { dollarVariance: number; qtyVariance: number },
  b: { dollarVariance: number; qtyVariance: number },
): number =>
  Math.abs(b.dollarVariance) - Math.abs(a.dollarVariance) ||
  Math.abs(b.qtyVariance) - Math.abs(a.qtyVariance);
