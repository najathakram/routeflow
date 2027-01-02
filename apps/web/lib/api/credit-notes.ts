import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "../api-client";
import { forgetKey, isSpentKey, postWithKey, targetKeys, useSayLost } from "../create-key";
import { invalidateInvoiceMoney } from "./invoices";
import { auditHistoryKey } from "./audit";
import type {
  CreditNoteStatus,
  CreditNoteSummary,
  CreditNoteVoidPreview,
  FiledPeriod,
  MemoAutoApplyResult,
  ReissueCreditNoteInput,
  ReissueCreditNoteResult,
  RefundHistoryLine,
  CreditUseLine,
} from "@routeflow/types";
import type { LocalErrorToastOption } from "@/lib/local-error-toast";

// ─── Types ────────────────────────────────────────────────────────────────────

export type { CreditNoteStatus };

export interface CreditNote {
  id: string;
  creditNoteNumber: string;
  customerId: string;
  customer?: { id: string; businessName: string; contactName?: string; address?: string };
  invoiceId?: string;
  /** F09/R10: the linked invoice's number, so the UI never has to show a raw UUID. */
  invoice?: { id: string; invoiceNumber: string };
  status: CreditNoteStatus;
  /** Optional on the wire in some responses — fall back to createdAt for display. */
  issueDate?: string;
  amount: number;
  /**
   * P5-13: dollars already consumed by applications (manual or auto). Open/remaining
   * balance is ALWAYS `amount - amountUsed`, never `amount` alone — a partially
   * applied ISSUED note still carries a nonzero amountUsed.
   */
  amountUsed: number;
  reason: string;
  notes?: string;
  /** P5-13: optional expiry — a computed filter, never a status flip. Past this date
   *  the note is excluded from the wallet and can no longer be applied. */
  expiresAt?: string;
  /** P5-13: stamped on first application (manual or auto). */
  appliedAt?: string;
  /** P5-13: true if any application of this note happened via auto-apply at send. */
  autoApplied?: boolean;
  /** #2648: the note's split across its source invoice's lines (empty for a lump-sum credit). */
  items?: Array<{ invoiceItemId: string | null; amount: number; qty: number }>;
  /** SA-1552 PR5: one line per refund of this memo, the PAID total, and what was applied to invoices (amountUsed less the payout). */
  refunds?: RefundHistoryLine[];
  /** W-1473 U1: where the memo went (staff reads only; absent from an older api) */
  uses?: CreditUseLine[];
  usesMore?: number;
  paidOut?: number;
  amountApplied?: number;
  createdAt: string;
  updatedAt: string;
}

interface PaginatedResponse<T> {
  data: T[];
  meta: { total: number; page: number; limit: number; totalPages: number };
}

// ─── Queries ──────────────────────────────────────────────────────────────────

export function useCreditNotes(
  params?: {
    status?: string;
    search?: string;
    dateFrom?: string;
    dateTo?: string;
    /** Customer-scoped lookup — backs the order-builder credit picker. */
    customerId?: string;
    page?: number;
    limit?: number;
  },
  options?: { enabled?: boolean },
) {
  return useQuery<PaginatedResponse<CreditNote>>({
    queryKey: ["credit-notes", params],
    queryFn: () => apiClient.get("/credit-notes", { params }).then((r) => r.data),
    ...options,
  });
}

/**
 * B238: the credit-notes page's status counters and money tiles, computed by the server over EVERY note (never a client
 * `useCreditNotes({ limit: 999 })` fetch-all, which drops whatever a page cap would have held). `today` is the VIEWER's own
 * calendar day (`YYYY-MM-DD`). Keyed under `["credit-notes"]`, so every mutation here that invalidates that prefix refreshes it.
 */
export function useCreditNoteSummary(today: string) {
  return useQuery<CreditNoteSummary>({
    queryKey: ["credit-notes", "summary", today],
    queryFn: () =>
      apiClient.get("/credit-notes/summary", { params: { today } }).then((r) => r.data),
    enabled: !!today,
  });
}

export function useCreditNote(id: string) {
  return useQuery<CreditNote>({
    queryKey: ["credit-notes", id],
    queryFn: () => apiClient.get(`/credit-notes/${id}`).then((r) => r.data),
    enabled: !!id,
  });
}

/** One read beside the page's own: when it fails, the page stays as it is. */
export function useReadCreditNote(id: string) {
  const qc = useQueryClient();
  return async () => {
    const { data } = await apiClient.get<CreditNote>(`/credit-notes/${id}`);
    qc.setQueryData(["credit-notes", id], data);
    return data;
  };
}

// ─── Mutations ────────────────────────────────────────────────────────────────

export interface CreateCreditNoteDto {
  customerId: string;
  invoiceId?: string;
  amount: number;
  reason?: string;
  /**
   * @deprecated Neither field has a `CreditNote` column and the server accepts-and-ignores
   * both purely so in-flight old bundles don't 400 under `forbidNonWhitelisted`. Optional
   * here so current code never sends them — otherwise the server-side deprecation could
   * never be retired.
   */
  issueDate?: string;
  /** @deprecated See `issueDate`. */
  notes?: string;
  /**
   * Optional invoice-line linkage. Present => the credit is attributed to specific
   * invoice lines and (for regulated lines) reverses the regulated category ledger.
   * Absent => a lump-sum credit that books no regulated reversal.
   */
  items?: Array<{ invoiceItemId: string; amount: number; qty?: number }>;
  /** P5-13: optional ISO date after which this credit is excluded from the wallet
   *  and can never be applied (manual or auto). Must be in the future. */
  expiresAt?: string;
  /** IF-2c0: the source invoice's `updatedAt` as the caller saw it (needs `invoiceId`); a mismatch is 409 INVOICE_STALE. */
  expectedInvoiceUpdatedAt?: string;
  /**
   * W-1884: this memo credits what was paid beyond this invoice total (the total the edit review showed; needs `invoiceId`). The
   * server refuses an amount above the cash paid beyond it that no earlier memo of the invoice already credited.
   */
  excessOverTotal?: number;
}

/** POST /credit-notes answers the saved note plus, when "Automatically apply credits" ran, what the pass did (R-1616).
 *  `autoApplyResult`, never `autoApplied`: that is the note's own boolean column. */
export type CreatedCreditNote = CreditNote & {
  autoApplyResult?: MemoAutoApplyResult;
  replayed?: boolean;
};

export function useCreateCreditNote(options?: LocalErrorToastOption) {
  const qc = useQueryClient();
  const sayGone = useSayLost("", "", true);
  return useMutation<CreatedCreditNote, Error, CreateCreditNoteDto & { idempotencyKey?: string }>({
    meta: options?.localErrorToast ? { localErrorToast: options.localErrorToast } : undefined,
    // W-1722: a host's own key makes a retry of the same prompt a replay (IF-2c0); W-3715: every other form shares one.
    mutationFn: ({ idempotencyKey, ...dto }) =>
      idempotencyKey
        ? apiClient
            .post("/credit-notes", dto, { headers: { "Idempotency-Key": idempotencyKey } })
            .then((r) => r.data)
        : postWithKey("/credit-notes", dto, targetKeys(`memo:${dto.customerId}`)),
    onError: (err) => void (isSpentKey(err) && sayGone(err)), // a lost answer: the form says it
    // B343: the customer statement's outstanding/available-credit figures come from a
    // separate query (useCustomerStatement) that this mutation never invalidated — a
    // statement left open showed pre-credit-note numbers until an unrelated remount.
    onSuccess: (data) => {
      qc.invalidateQueries({ queryKey: ["credit-notes"] });
      qc.invalidateQueries({ queryKey: ["customers", data.customerId, "statement"] });
      // a note given "for INV-n" changes what that invoice shows (credited figure, balance once applied)
      invalidateInvoiceMoney(qc, data.invoiceId);
    },
  });
}

/** W-3715: one key per memo until the answer is known, so a second part applied on purpose gets its own. */
export const memoApplyKey = (id: string) => `memo-apply:${id}`;
export function useApplyCreditNote() {
  const qc = useQueryClient();
  return useMutation<CreditNote, Error, { id: string; invoiceId: string }>({
    meta: { localErrorToast: true }, // the page says it
    mutationFn: async ({ id, invoiceId }) => {
      const apply = () =>
        postWithKey<CreditNote & { payments?: { creditNoteId?: string; status: string }[] }>(
          `/credit-notes/${id}/apply`,
          { invoiceId },
          targetKeys(memoApplyKey(id)),
        );
      const repeat = !!targetKeys(memoApplyKey(id)).peek(); // an earlier answer is still unknown
      const answer = await apply();
      // a repeat answers with the invoice as it is now: the use may have been taken off since, then it is made now
      const on = answer.payments?.some((p) => p.creditNoteId === id && p.status !== "VOID") ?? true;
      return on || !repeat ? answer : apply();
    },
    onSuccess: (data, { id, invoiceId }) => {
      qc.invalidateQueries({ queryKey: ["credit-notes"] });
      qc.invalidateQueries({ queryKey: ["credit-notes", id] });
      qc.invalidateQueries({ queryKey: auditHistoryKey("CreditNote", id) }); // W-1504 R16
      // B76: the applied credit changes the invoice's balance, so the order's invoice badge refreshes too.
      invalidateInvoiceMoney(qc, invoiceId);
      qc.invalidateQueries({ queryKey: ["customers", data.customerId, "statement"] });
    },
  });
}

/**
 * Un-apply (part of) a credit note from one invoice — the inverse of
 * useApplyCreditNote. Restores the wallet balance, reverts the credit note's
 * status when it's no longer fully consumed, and reduces/removes the order's
 * stored intent so a later settle doesn't just re-apply it.
 */
export function useUnapplyCreditNote() {
  const qc = useQueryClient();
  return useMutation<CreditNote, Error, { id: string; invoiceId: string }>({
    mutationFn: ({ id, invoiceId }) =>
      apiClient.post(`/credit-notes/${id}/unapply`, { invoiceId }).then((r) => r.data),
    onSuccess: (data, { id, invoiceId }) => {
      forgetKey(memoApplyKey(id)); // or applying it again would only repeat the answer of the use just removed
      qc.invalidateQueries({ queryKey: ["credit-notes"] });
      qc.invalidateQueries({ queryKey: ["credit-notes", id] });
      qc.invalidateQueries({ queryKey: auditHistoryKey("CreditNote", id) }); // W-1504 R16
      // #2404 / B76: the order's "Applied credits" panel and invoice badge refresh too.
      invalidateInvoiceMoney(qc, invoiceId);
      qc.invalidateQueries({ queryKey: ["customers", data.customerId, "statement"] });
    },
  });
}

export interface UpdateCreditNoteDto {
  /** Descriptive text — editable on any non-VOID note (a VOID note is not editable: 409). */
  reason?: string;
  /** Only settable while the credit note is ISSUED (server rejects otherwise). */
  expiresAt?: string | null;
}

export function useUpdateCreditNote() {
  const qc = useQueryClient();
  return useMutation<CreditNote, Error, { id: string } & UpdateCreditNoteDto>({
    meta: { localErrorToast: true }, // the page says it
    mutationFn: ({ id, ...dto }) => apiClient.patch(`/credit-notes/${id}`, dto).then((r) => r.data),
    onSuccess: (_, { id }) => {
      qc.invalidateQueries({ queryKey: ["credit-notes"] });
      qc.invalidateQueries({ queryKey: ["credit-notes", id] });
      qc.invalidateQueries({ queryKey: auditHistoryKey("CreditNote", id) }); // W-1504 R16
    },
  });
}

export type VoidPreview = CreditNoteVoidPreview;

export function useVoidPreview(id: string, enabled: boolean) {
  return useQuery<VoidPreview>({
    queryKey: ["credit-notes", id, "void-preview"],
    queryFn: () => apiClient.get(`/credit-notes/${id}/void-preview`).then((r) => r.data),
    enabled: !!id && enabled,
    staleTime: 0,
  });
}

/**
 * SA-436 PR-2 (#2402) / #2540: void a credit note AFTER un-applying it everywhere (each pair is
 * remembered so the auto-apply sweep cannot re-apply it), with an optional reason for the audit.
 */
export function useVoidWithReversal() {
  const qc = useQueryClient();
  return useMutation<
    {
      creditNote: CreditNote;
      reopened: Array<{ invoiceId: string; invoiceNumber: string; amount: number }>;
      /** SA-839 §3: the filed month the void's ledger correction answers (null when none). */
      amendedPeriod?: FiledPeriod | null;
    },
    Error,
    { id: string; reason?: string }
  >({
    meta: { localErrorToast: true }, // the page says it
    mutationFn: ({ id, reason }) =>
      apiClient
        .post(`/credit-notes/${id}/void-with-reversal`, reason ? { reason } : {})
        .then((r) => r.data),
    onSuccess: (data, { id }) => {
      qc.invalidateQueries({ queryKey: ["credit-notes"] });
      qc.invalidateQueries({ queryKey: ["credit-notes", id] });
      qc.invalidateQueries({ queryKey: auditHistoryKey("CreditNote", id) }); // W-1504 R16
      invalidateInvoiceMoney(qc);
      qc.invalidateQueries({ queryKey: ["customers", data.creditNote.customerId, "statement"] });
    },
  });
}

/** #2648 / SA-535(b): an amount/line edit (void-with-reversal + an unapplied replacement). */
export type ReissueCreditNoteDto = ReissueCreditNoteInput;
export type ReissueResult = ReissueCreditNoteResult<CreditNote>;

export function useReissueCreditNote() {
  const qc = useQueryClient();
  return useMutation<
    ReissueResult,
    Error,
    { id: string; idempotencyKey: string } & ReissueCreditNoteDto
  >({
    meta: { localErrorToast: true }, // the page says it
    mutationFn: ({ id, idempotencyKey, ...dto }) =>
      apiClient
        .post(`/credit-notes/${id}/reissue`, dto, {
          headers: { "Idempotency-Key": idempotencyKey },
        })
        .then((r) => r.data),
    onSuccess: (data, { id }) => {
      qc.invalidateQueries({ queryKey: ["credit-notes"] });
      qc.invalidateQueries({ queryKey: ["credit-notes", id] });
      qc.invalidateQueries({ queryKey: auditHistoryKey("CreditNote", id) }); // W-1504 R16
      invalidateInvoiceMoney(qc);
      qc.invalidateQueries({ queryKey: ["customers", data.creditNote.customerId, "statement"] });
    },
  });
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Open (remaining) balance on a credit note — `amount - amountUsed`, NEVER
 * `amount` alone (a partially-applied ISSUED note still carries a nonzero
 * amountUsed). A VOID memo has nothing left to spend, whatever those say (B1660).
 * Display-only client math; the server clamp is the real source of truth for
 * what actually applies.
 */
export function openCreditBalance(
  cn: Pick<CreditNote, "amount" | "amountUsed" | "status">,
): number {
  if (cn.status === "VOID") return 0;
  const remaining = Number(cn.amount) - Number(cn.amountUsed ?? 0);
  return Math.max(0, Math.round(remaining * 100) / 100);
}

// ─── Paper and email (W-3658) ─────────────────────────────────────────────────

/** The memo's PDF bytes, for Print and PDF; the page words a failure itself. */
export function useCreditMemoPdf() {
  return useMutation<Blob, Error, string>({
    mutationFn: (id) =>
      apiClient.get<Blob>(`/credit-notes/${id}/pdf`, { responseType: "blob" }).then((r) => r.data),
    meta: { localErrorToast: true } satisfies LocalErrorToastOption,
  });
}

/** Email the memo to the address on file. Resolves only when the server says it was sent. */
export function useEmailCreditMemo() {
  const qc = useQueryClient();
  return useMutation<{ success: true; sentTo: string; warning?: string }, Error, string>({
    mutationFn: (id) => apiClient.post(`/credit-notes/${id}/send-email`).then((r) => r.data),
    onSuccess: (_res, id) => {
      qc.invalidateQueries({ queryKey: auditHistoryKey("CreditNote", id) }); // the History line
    },
    meta: { localErrorToast: true } satisfies LocalErrorToastOption,
  });
}
