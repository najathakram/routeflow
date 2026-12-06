"use client";

import { invoiceItemDisplayLines, showPerPieceColumn } from "@/lib/invoice-item-display-lines";
import { isSendOutOfStep, sendOutOfStepToast } from "@/lib/invoice-send-refusal";
import * as React from "react";
import Link from "next/link";
import {
  ArrowLeft,
  Send,
  CreditCard,
  Download,
  Printer,
  Copy,
  Ban,
  Loader2,
  CheckCircle2,
  Pencil,
  Trash2,
  AlertTriangle,
  XCircle,
  MoreHorizontal,
  ChevronDown,
  Info,
  AlertCircle,
  CheckCheck,
  BookOpen,
  RotateCcw,
  Package,
  SlidersHorizontal,
  Paperclip,
  Eye,
  Upload,
  X,
  Clock,
  Wallet,
} from "lucide-react";
import { Button, Card, Modal, cn, TAP_TARGET, useToast } from "@routeflow/ui/web";
import { usePageTitle } from "@/lib/page-title-context";
import { InvoiceStatusBadge, invoiceDetailFacts } from "@/lib/invoice-status-display";
import {
  useInvoice,
  useSendInvoice,
  useSendInvoiceEmail,
  useSendInvoiceReminder,
  useVoidInvoice,
  useReopenInvoice,
  useRecordInvoicePayment,
  useWriteOffInvoice,
  useUpdateInvoicePayment,
  useDeleteInvoicePayment,
  useUploadPaymentImage,
  useDeletePaymentImage,
  useGetPaymentImageUrl,
  useDownloadInvoicePdf,
  type InvoicePdfVariant,
  deriveInvoiceVariant,
  useRevertInvoiceToDraft,
  useUnvoidInvoice,
  useUpdateInvoiceShipment,
  useUpdateInvoiceTerms,
  useSetCheckStatus,
  useApplyAdvanceToInvoice,
  type Invoice,
  type InvoiceStatus,
  type InvoicePayment,
  type CheckStatus,
} from "@/lib/api/invoices";
import { isPendingMirrorInvoice, pendingMirrorBannerTail } from "@/lib/invoice-pending-mirror";
import { InvoicePreviewToggle } from "./InvoicePreviewToggle";
import { StatusRibbon } from "./StatusRibbon";
import { useCounterSaleGate } from "@/lib/api/counter-sale";
import { isStoreOnly } from "@/lib/counter-sale";
import { canSendReminder } from "@/lib/invoice-reminder";
import { canEmailAgain, invoiceSendStateLine, sendsAfterLabel } from "@/lib/invoice-send-state";
import { PackingSlipButton } from "@/components/PackingSlipButton";
import { EmailInvoiceAction } from "@/components/invoices/EmailInvoiceAction";
import { ToCollectChip } from "@/components/ToCollectChip";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { invoiceEditRefusalCopy } from "@/lib/invoice-edit-refusal-copy";
import { useDeniedGroups } from "@/lib/api/my-permissions";
import { InvoiceRevisionHistory } from "./_components/InvoiceRevisionHistory";
import { RevisedSendPrompt } from "./_components/RevisedSendPrompt";
import { useTrackedCategories } from "@/lib/api/tracked-categories";
import { useUnapplyCreditNote } from "@/lib/api/credit-notes";
import { useCustomerAdvancePayments } from "@/lib/api/customers";
import { fmt, fmtCalendarDate, fmtDate, isInternalEmail } from "@/lib/formatting";
import { seesStaffControls } from "@/lib/default-unit-line";
import { EditTermsModal, editTermsErrorCopy, type EditTermsFields } from "./EditTermsModal";
import {
  basePriceText,
  editPaymentCap,
  baseUnitSuffix,
  formatPerBaseUnitPrice,
  resolveConfirmedAmounts,
  formatInvoiceLineCounts,
} from "@routeflow/pricing";
import { useInvoiceTaxSplit } from "@/lib/use-invoice-tax-split";
import { useDuplicateInvoiceAction } from "@/lib/use-duplicate-invoice-action";
import { RestrictionOverrideNote } from "@/components/RestrictionOverrideNote";
import { invoiceLineQtyText } from "@/lib/invoice-line-unit";
import { CategorySummary } from "./CategorySummary";
import { invoiceCategorySummary, invoiceLineSections } from "@/lib/invoice-line-sections";
import { ComponentSubLines } from "@/components/ComponentSubLines";
import { InvoiceDisplayRows, displayQtyText } from "@/components/InvoiceDisplayRows";
import { CHECK_TRANSITIONS, PAYMENT_NO_LONGER_FITS_COPY, withRecordAnyway } from "@routeflow/types";
import { unvoidAmendedPeriodNote, type UnvoidInvoiceResult } from "@routeflow/types";
import { InvoiceTotalsSummary } from "./InvoiceTotalsSummary";
import { InvoiceLineAmount } from "./InvoiceLineAmount";
import { InvoiceLinePrice } from "./InvoiceLinePrice";
import { TenantInvoiceRevisionMarks } from "@/components/InvoiceRevisionMarks";
import { RemoveCreditButton } from "./RemoveCreditButton";
import { AdjustPricesPanel } from "./AdjustPricesPanel";
import {
  SELECTABLE_PAYMENT_METHODS,
  PAYMENT_METHOD_LABELS,
  PAYMENT_METHOD_COLORS,
  paymentMethodLabel,
  type AnyPaymentMethod,
  type SelectablePaymentMethod,
} from "@/lib/payment-methods";
import { TenantLogo } from "@/components/TenantLogo";
import { ShipmentCard } from "@/components/ShipmentCard";
import { AuditHistoryPanel } from "@/components/audit/AuditHistoryPanel";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { useCreditLimitGuard } from "@/components/CreditLimitGuardDialog";
import { useTenant } from "@/components/tenant-provider";
import { isAccountAdmin } from "@/lib/auth";
import { useAuth } from "@/lib/auth-context";
import { ReviewFlagNotice } from "@/components/ReviewFlagNotice";
import { HandOverStamp } from "@/components/HandOverStamp";
import { seesHandOverStamp } from "@/lib/handover-stamp";
import { isPaidAtSale, termsAndConditionsToShow } from "@/lib/invoice-sale-terms";
import {
  tenantDateOf,
  tenantTodayIso,
  useResyncOnZone,
  useTenantTimeZone,
  useTenantToday,
} from "@/lib/tenant-timezone";
import { LinkedOrderLine, OrderPreviewModal } from "../../_components/LinkedDocPreviewModal";
import { UpdateFromOrderAction } from "./_components/UpdateFromOrderAction";
import { VoidPaymentModal } from "./VoidPaymentModal";
import { VoidedPaymentLine } from "./VoidedPaymentLine";
import { usePrintInvoice } from "@/lib/use-print-invoice";
import { dayClosedCopy } from "@/lib/day-closed-copy";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { toastDuplicatePaymentRef } from "@/lib/duplicate-payment-ref";
import { unvoidRefusalCopy } from "@/lib/unvoid-refusal-copy";
import { useRestrictionWarningRetry } from "@/lib/use-restriction-warning-retry";
import { voidFailureToast } from "@/lib/invoice-void-copy";
import { isOpenInvoiceStatus } from "@/lib/open-invoice-status";
import { ReadOnlyHint, WriteButton, useReadOnlyGate } from "@/lib/read-only-gate";
import { GiveCreditAction } from "./GiveCreditAction";
import {
  PAYMENT_PHOTO_LATER_COPY,
  finishFoundPayment,
  forgetPaymentProof,
  paymentKeyRefusalCopy,
  rememberPaymentProof,
  paymentKeyScope,
  usePaymentSubmitKey,
} from "@/lib/payment-submit-key";
import {
  usePaymentStatusCheck,
  type PaymentStatusCheck as PaymentStatusCheckState,
} from "@/lib/use-payment-status-check";
import { PaymentStatusCheck } from "@/components/PaymentStatusCheck";
import { PAYMENT_STATUS_COPY } from "@routeflow/types/payment-submit-key";
import { LineNote } from "@/components/LineNote";
import { withCcNote, withCopyNote } from "@/lib/invoice-email-copy";
import { useInvoiceCc } from "@/lib/api/invoice-cc"; // IF-8b

// ─── Credit-note relation on a payment row ─────────────────────────────────────
// WP2 (invoices.service.ts findOne) includes `creditNote: {id, creditNoteNumber,
// reason, ...}` on CREDIT_NOTE payments. The shared `InvoicePayment` type
// (lib/api/invoices.ts) isn't part of this package's file set, so read it via a
// local, narrowly-typed cast rather than widening that shared interface here.
interface PaymentCreditNoteInfo {
  id: string;
  creditNoteNumber: string;
  reason?: string | null;
}

function creditNoteOf(pmt: InvoicePayment): PaymentCreditNoteInfo | null {
  const withCn = pmt as unknown as { creditNote?: PaymentCreditNoteInfo | null };
  return withCn.creditNote ?? null;
}

const methodLabel = paymentMethodLabel;

function methodBadgeClass(method: string) {
  return PAYMENT_METHOD_COLORS[method as AnyPaymentMethod] ?? "bg-gray-100 text-gray-600";
}

// ─── Check lifecycle (Recorded → Deposited → Cleared → Bounced) ───────────────

// P5-12 / post-dated check payments PR-1: `CHECK_TRANSITIONS` (legal FORWARD transitions for a
// CHECK payment, so the dropdown greys out illegal jumps before the request round-trips) now
// comes from `@routeflow/types` — the ONE canonical copy shared with the API
// (`invoices.service.ts`) and mobile (`payments-logic.ts`), which used to each hand-maintain an
// identical local const. See `packages/types/api/checks.ts` for the V1-only rule.

const CHECK_STATUS_META: Record<CheckStatus, { label: string; className: string }> = {
  RECORDED: { label: "Check recorded", className: "bg-gray-100 text-gray-600" },
  DEPOSITED: { label: "Deposited", className: "bg-blue-100 text-blue-700" },
  CLEARED: { label: "Cleared", className: "bg-success-bg text-success" },
  BOUNCED: { label: "Bounced (NSF)", className: "bg-danger/10 text-danger" },
};

/**
 * Where a CHECK payment sits in its lifecycle. `null` on non-check payments,
 * and also on a payment that was manually voided (via the pre-P5-12
 * void-payment action) rather than through the bounce flow — we can't know
 * whether it bounced, so no badge is shown rather than guessing RECORDED.
 */
function effectiveCheckStatus(pmt: InvoicePayment): CheckStatus | null {
  if (pmt.method !== "CHECK") return null;
  if (pmt.checkStatus) return pmt.checkStatus;
  if (pmt.status === "VOID") return null;
  return "RECORDED";
}

function CheckStatusBadge({ status }: { status: CheckStatus }) {
  const meta = CHECK_STATUS_META[status];
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold",
        meta.className,
      )}
    >
      {status === "BOUNCED" && <XCircle className="h-3 w-3" />}
      {status === "CLEARED" && <CheckCircle2 className="h-3 w-3" />}
      {meta.label}
    </span>
  );
}

/**
 * F03/R2 (REG-B11) — a payment recorded with `status: "DRAFT"` has NOT been
 * confirmed and is excluded from every CONFIRMED_PAYMENT sum on the server
 * (balanceDue, dashboards, PDF, email — invoices.service.ts's payment
 * predicate). Money still owed can otherwise look paid here, so the row must
 * say so instead of rendering identically to a confirmed payment.
 */
function DraftPaymentBadge() {
  return (
    <span
      className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-700"
      title="Not yet confirmed — this amount is not counted toward the balance due"
    >
      <Clock className="h-3 w-3" />
      Draft — unconfirmed
    </span>
  );
}

// ─── "What's Next" guidance banner ────────────────────────────────────────────

function WhatsNextBanner({
  state,
  lateBy,
  partial,
  onRecordPayment,
}: {
  state: string;
  lateBy: string;
  partial: boolean;
  onRecordPayment: () => void;
}) {
  if (state === "DRAFT") {
    return (
      <div className="flex items-start gap-3 rounded-lg border border-blue-200 bg-blue-50 px-4 py-3">
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-blue-500" />
        <p className="text-sm text-blue-700">
          Review this invoice and send it to your customer when ready.
        </p>
      </div>
    );
  }

  if (state === "SENT" || state === "VIEWED") {
    return (
      <div className="flex items-center justify-between gap-3 rounded-lg border border-blue-200 bg-blue-50 px-4 py-3">
        <div className="flex items-start gap-3">
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-blue-500" />
          <p className="text-sm text-blue-700">
            <strong>Invoice has been sent.</strong> Record payment as soon as you receive it.
          </p>
        </div>
        <WriteButton
          size="sm"
          onClick={onRecordPayment}
          leftIcon={<CreditCard className="h-4 w-4" />}
        >
          Record payment
        </WriteButton>
      </div>
    );
  }

  if (state === "PARTIAL") {
    return (
      <div className="flex items-center justify-between gap-3 rounded-lg border border-yellow-200 bg-yellow-50 px-4 py-3">
        <div className="flex items-start gap-3">
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-yellow-600" />
          <p className="text-sm text-yellow-700">
            <strong>Partial payment received.</strong> Follow up for the remaining balance.
          </p>
        </div>
        <WriteButton
          size="sm"
          onClick={onRecordPayment}
          leftIcon={<CreditCard className="h-4 w-4" />}
        >
          Record payment
        </WriteButton>
      </div>
    );
  }

  if (state === "OVERDUE") {
    return (
      <div className="flex items-center justify-between gap-3 rounded-lg border border-orange-200 bg-orange-50 px-4 py-3">
        <div className="flex items-start gap-3">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-orange-500" />
          <p className="text-sm text-orange-700">
            {partial ? (
              <>
                <strong>Partial payment received; overdue{lateBy}.</strong> Follow up for the
                remaining balance.
              </>
            ) : (
              <>
                <strong>This invoice is overdue{lateBy}.</strong> Contact your customer for payment.
              </>
            )}
          </p>
        </div>
        <WriteButton
          size="sm"
          variant="secondary"
          onClick={onRecordPayment}
          leftIcon={<CreditCard className="h-4 w-4" />}
          className="border-orange-300 text-orange-700 hover:bg-orange-100"
        >
          Record payment
        </WriteButton>
      </div>
    );
  }

  if (state === "PAID") {
    return (
      <div className="flex items-start gap-3 rounded-lg border border-green-200 bg-green-50 px-4 py-3">
        <CheckCheck className="mt-0.5 h-4 w-4 shrink-0 text-green-600" />
        <p className="text-sm text-green-700">
          <strong>Invoice has been paid in full.</strong>
        </p>
      </div>
    );
  }

  if (state === "WRITTEN_OFF") {
    return (
      <div className="flex items-start gap-3 rounded-lg border border-stone-200 bg-stone-50 px-4 py-3">
        <BookOpen className="mt-0.5 h-4 w-4 shrink-0 text-stone-500" />
        <p className="text-sm text-stone-600">This invoice has been written off.</p>
      </div>
    );
  }

  return null;
}

// ─── Record payment modal ─────────────────────────────────────────────────────

interface PaymentFormState {
  method: SelectablePaymentMethod;
  amount: string;
  /** YYYY-MM-DD. */
  paidAt: string;
  /** YYYY-MM-DD, empty when unknown. Never capped — a post-dated check settles in the future. */
  settledAt: string;
  reference: string;
  notes: string;
}

const BANK_DATE_LABEL = "Money received in bank";
const BANK_DATE_HELP =
  "When the funds actually landed in your account — e.g. a post-dated check's clearing date. Leave blank if unknown.";

function RecordPaymentModal({
  isOpen,
  onClose,
  onRecord,
  balanceDue,
  isPending,
  statusCheck,
  prefill,
}: {
  isOpen: boolean;
  onClose: () => void;
  onRecord: (data: PaymentFormState, file: File | null) => void;
  balanceDue: number;
  isPending: boolean;
  /** SA-824: the unknown-outcome "Check payment status" state (Record is off while it is unknown). */
  statusCheck: PaymentStatusCheckState;
  /** W-1503 H-3w: "Record again" on a voided row opens the form filled from that row. */
  prefill?: Partial<PaymentFormState> | null;
}) {
  const zone = useTenantTimeZone(); // SA-943: the business's today, not the UTC day
  const [form, setForm] = React.useState<PaymentFormState>({
    method: "ACH",
    amount: "",
    paidAt: tenantTodayIso(zone),
    settledAt: "",
    reference: "",
    notes: "",
  });
  useResyncOnZone(zone, tenantTodayIso, form.paidAt, (paidAt) =>
    setForm((f) => ({ ...f, paidAt })),
  );
  const [amountError, setAmountError] = React.useState("");
  const [file, setFile] = React.useState<File | null>(null);
  const fileInputRef = React.useRef<HTMLInputElement>(null);

  React.useEffect(() => {
    if (isOpen) {
      setForm({
        method: "ACH",
        amount: balanceDue > 0 ? balanceDue.toFixed(2) : "",
        paidAt: tenantTodayIso(zone),
        settledAt: "",
        reference: "",
        notes: "",
        ...prefill,
      });
      setAmountError("");
      setFile(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- SA-943: the zone arriving mid-open must not wipe what was typed
  }, [isOpen, balanceDue, prefill]);

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (statusCheck.unknown) return; // SA-824: the status check comes before any new attempt
    const amt = parseFloat(form.amount);
    if (!form.amount || isNaN(amt) || amt <= 0) {
      setAmountError("Enter an amount greater than 0.");
      return;
    }
    setAmountError("");
    onRecord(form, file);
  }

  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Record payment"
      description="Log a payment received for this invoice."
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          <Button
            type="submit"
            form="invoice-payment-form"
            loading={isPending}
            disabled={statusCheck.unknown}
          >
            Record payment
          </Button>
        </>
      }
    >
      <form id="invoice-payment-form" onSubmit={handleSubmit} noValidate className="space-y-4">
        <PaymentStatusCheck status={statusCheck} />
        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy/80">Payment method</label>
          <select
            value={form.method}
            onChange={(e) =>
              setForm((f) => ({ ...f, method: e.target.value as PaymentFormState["method"] }))
            }
            className="h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
          >
            {SELECTABLE_PAYMENT_METHODS.map((m) => (
              <option key={m} value={m}>
                {PAYMENT_METHOD_LABELS[m]}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy/80">
            Amount Received ($)
          </label>
          <input
            type="number"
            step="0.01"
            min="0.01"
            placeholder="0.00"
            value={form.amount}
            onChange={(e) => setForm((f) => ({ ...f, amount: e.target.value }))}
            className={cn(
              "h-10 w-full rounded-lg border bg-white px-3 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500",
              amountError ? "border-danger" : "border-surface-border",
            )}
          />
          {amountError && <p className="mt-1 text-xs text-danger">{amountError}</p>}
        </div>

        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy/80">Payment date</label>
          <input
            type="date"
            value={form.paidAt}
            onChange={(e) => setForm((f) => ({ ...f, paidAt: e.target.value }))}
            className="h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
          <label className="mb-1.5 mt-3 block text-sm font-medium text-navy/60">
            {BANK_DATE_LABEL} (optional)
          </label>
          <input
            type="date"
            value={form.settledAt}
            onChange={(e) => setForm((f) => ({ ...f, settledAt: e.target.value }))}
            className="h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
          <p className="mt-1 text-xs text-navy/50">{BANK_DATE_HELP}</p>
        </div>

        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy/80">
            Reference # (optional)
          </label>
          <input
            type="text"
            placeholder="Check number, ACH ID…"
            value={form.reference}
            onChange={(e) => setForm((f) => ({ ...f, reference: e.target.value }))}
            className="h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
        </div>

        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy/80">Notes (optional)</label>
          <textarea
            rows={2}
            placeholder="Additional payment notes…"
            value={form.notes}
            onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))}
            className="w-full resize-none rounded-lg border border-surface-border bg-white px-3 py-2 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
        </div>

        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy/80">
            Attach image (optional)
          </label>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
          {file ? (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-surface-border bg-surface-raised px-3 py-2 text-sm text-navy">
              <span className="flex min-w-0 items-center gap-1.5">
                <Paperclip className="h-3.5 w-3.5 shrink-0 text-navy/70" />
                <span className="truncate">{file.name}</span>
              </span>
              <button
                type="button"
                onClick={() => setFile(null)}
                className={cn(
                  TAP_TARGET,
                  "shrink-0 text-navy/50 transition-colors hover:text-danger",
                )}
                title="Remove attachment"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-surface-border bg-white px-3 py-2 text-sm text-navy/70 transition-colors hover:bg-surface-raised"
            >
              <Paperclip className="h-3.5 w-3.5" />
              Attach receipt / check photo
            </button>
          )}
        </div>
      </form>
    </Modal>
  );
}

// ─── Apply advance modal (B13) ─────────────────────────────────────────────────

/**
 * Lists the customer's advance-payment wallet rows with a remaining balance
 * and applies the picked one to this invoice — mirrors mobile's
 * ApplyAdvanceSheet (apps/mobile/app/(operator)/(tabs)/invoices/[id].tsx), the
 * first client for this action. The server caps the applied amount at
 * min(wallet balance, invoice balance) and writes the InvoicePayment
 * (method ADVANCE, reference AP-<id8>); the client does no money math.
 */
function ApplyAdvanceModal({
  isOpen,
  onClose,
  customerId,
  invoiceId,
  invoiceNumber,
}: {
  isOpen: boolean;
  onClose: () => void;
  customerId: string;
  invoiceId: string;
  invoiceNumber: string;
}) {
  const { toast } = useToast();
  const { data, isLoading } = useCustomerAdvancePayments(customerId);
  const applyAdvance = useApplyAdvanceToInvoice();
  const open = (data ?? []).filter((ap) => Number(ap.balance) > 0.001);

  // F7 (money discipline): the client does no money math — the server caps the
  // applied amount at min(wallet balance, invoice balance) and is the only source of
  // truth for what actually landed (the mutation resolves the server's own
  // `appliedAmount`, reported in the success toast below).
  const handleApply = (advancePaymentId: string) => {
    if (
      !window.confirm(
        `Apply advance AP-${advancePaymentId.slice(0, 8)}? Up to the invoice's outstanding balance will be applied.`,
      )
    ) {
      return;
    }
    applyAdvance.mutate(
      { customerId, advancePaymentId, invoiceId },
      {
        onSuccess: (updated) => {
          toast({
            title: "Advance applied",
            description: `${fmt(updated.appliedAmount)} applied to ${invoiceNumber}.`,
            variant: "success",
          });
          onClose();
        },
        onError: (e: any) =>
          toast({
            title: "Could not apply advance",
            description: e?.response?.data?.message ?? e?.message ?? "Try again.",
            variant: "error",
          }),
      },
    );
  };

  return (
    <Modal open={isOpen} onClose={onClose} title="Apply advance">
      {isLoading ? (
        <p className="py-6 text-center text-sm text-navy/60">Loading…</p>
      ) : open.length === 0 ? (
        <p className="py-6 text-center text-sm text-navy/60">
          No advance balance for this customer. Record one from the customer page, or an overpaid
          standalone payment creates one automatically.
        </p>
      ) : (
        <div className="space-y-2">
          {open.map((ap) => {
            const remaining = Number(ap.balance) || 0;
            return (
              <button
                key={ap.id}
                type="button"
                disabled={applyAdvance.isPending}
                onClick={() => handleApply(ap.id)}
                className="flex w-full items-center justify-between rounded-lg border border-surface-border bg-white px-3 py-2.5 text-left text-sm transition-colors hover:bg-surface-raised disabled:opacity-50"
              >
                <span className="flex items-center gap-2 text-navy/80">
                  <Wallet className="h-3.5 w-3.5 text-navy/50" />
                  {ap.reference || `Advance · ${fmtDate(ap.createdAt)}`}
                </span>
                <span className="font-medium text-navy">{fmt(remaining)}</span>
              </button>
            );
          })}
        </div>
      )}
    </Modal>
  );
}

// ─── Edit payment modal ───────────────────────────────────────────────────────

function EditPaymentModal({
  isOpen,
  onClose,
  onSave,
  payment,
  maxAmount,
  isPending,
}: {
  isOpen: boolean;
  onClose: () => void;
  onSave: (data: PaymentFormState) => void;
  payment: InvoicePayment | null;
  maxAmount: number;
  isPending: boolean;
}) {
  const { toast } = useToast();
  const zone = useTenantTimeZone(); // SA-943: the edit box shows the stored instant's TENANT-local day
  const [form, setForm] = React.useState<PaymentFormState>({
    method: "ACH",
    amount: "",
    paidAt: tenantTodayIso(zone),
    settledAt: "",
    reference: "",
    notes: "",
  });
  // The edit box shows the stored instants in the zone that arrives after the modal opened.
  useResyncOnZone(
    zone,
    (z) => (payment ? tenantDateOf(payment.paidAt ?? payment.createdAt, z) : tenantTodayIso(z)),
    form.paidAt,
    (paidAt) => setForm((f) => ({ ...f, paidAt })),
  );
  useResyncOnZone(
    zone,
    (z) => tenantDateOf(payment?.settledAt, z),
    form.settledAt,
    (settledAt) => setForm((f) => ({ ...f, settledAt })),
  );
  const [amountError, setAmountError] = React.useState("");
  const imageFileInputRef = React.useRef<HTMLInputElement>(null);
  const uploadPaymentImage = useUploadPaymentImage();
  const deletePaymentImage = useDeletePaymentImage();
  const getPaymentImageUrl = useGetPaymentImageUrl();

  React.useEffect(() => {
    if (isOpen && payment) {
      setForm({
        method: payment.method as PaymentFormState["method"],
        amount: Number(payment.amount).toFixed(2),
        paidAt: tenantDateOf(payment.paidAt ?? payment.createdAt, zone),
        settledAt: tenantDateOf(payment.settledAt, zone),
        reference: payment.reference ?? "",
        notes: payment.notes ?? "",
      });
      setAmountError("");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- SA-943: the zone arriving mid-open must not wipe what was typed
  }, [isOpen, payment]);

  function handleViewImage() {
    if (!payment) return;
    getPaymentImageUrl.mutate(payment.id, {
      onSuccess: (res) => window.open(res.url, "_blank", "noopener,noreferrer"),
      onError: () => toast({ title: "Failed to load image", variant: "error" }),
    });
  }

  function handleReplaceImage(newFile: File) {
    if (!payment) return;
    uploadPaymentImage.mutate(
      { paymentId: payment.id, file: newFile },
      {
        onSuccess: () => toast({ title: "Image updated", variant: "success" }),
        onError: () => toast({ title: "Failed to upload image", variant: "error" }),
      },
    );
  }

  function handleRemoveImage() {
    if (!payment) return;
    deletePaymentImage.mutate(payment.id, {
      onSuccess: () => toast({ title: "Image removed", variant: "success" }),
      onError: () => toast({ title: "Failed to remove image", variant: "error" }),
    });
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const amt = parseFloat(form.amount);
    if (!form.amount || isNaN(amt) || amt <= 0) {
      setAmountError("Enter an amount greater than 0.");
      return;
    }
    if (amt > maxAmount + 0.001) {
      setAmountError(`Amount cannot exceed remaining balance of ${fmt(maxAmount)}.`);
      return;
    }
    setAmountError("");
    onSave(form);
  }

  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Edit payment"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          <Button type="submit" form="edit-payment-form" loading={isPending}>
            Save Changes
          </Button>
        </>
      }
    >
      <form id="edit-payment-form" onSubmit={handleSubmit} noValidate className="space-y-4">
        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy/80">Payment method</label>
          <select
            value={form.method}
            onChange={(e) =>
              setForm((f) => ({ ...f, method: e.target.value as PaymentFormState["method"] }))
            }
            className="h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
          >
            {SELECTABLE_PAYMENT_METHODS.map((m) => (
              <option key={m} value={m}>
                {PAYMENT_METHOD_LABELS[m]}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy/80">Amount ($)</label>
          <input
            type="number"
            step="0.01"
            min="0.01"
            value={form.amount}
            onChange={(e) => setForm((f) => ({ ...f, amount: e.target.value }))}
            className={cn(
              "h-10 w-full rounded-lg border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500",
              amountError ? "border-danger" : "border-surface-border",
            )}
          />
          {amountError && <p className="mt-1 text-xs text-danger">{amountError}</p>}
        </div>
        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy/80">Payment date</label>
          <input
            type="date"
            value={form.paidAt}
            onChange={(e) => setForm((f) => ({ ...f, paidAt: e.target.value }))}
            className="h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
          <label className="mb-1.5 mt-3 block text-sm font-medium text-navy/60">
            {BANK_DATE_LABEL} (optional)
          </label>
          <input
            type="date"
            value={form.settledAt}
            onChange={(e) => setForm((f) => ({ ...f, settledAt: e.target.value }))}
            className="h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
          <p className="mt-1 text-xs text-navy/50">{BANK_DATE_HELP}</p>
        </div>
        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy/80">
            Reference # (optional)
          </label>
          <input
            type="text"
            value={form.reference}
            onChange={(e) => setForm((f) => ({ ...f, reference: e.target.value }))}
            className="h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
        </div>
        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy/80">Notes (optional)</label>
          <textarea
            rows={2}
            value={form.notes}
            onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))}
            className="w-full resize-none rounded-lg border border-surface-border bg-white px-3 py-2 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
        </div>
      </form>

      {/* Receipt image — View / Replace / Remove act immediately (the payment
          already exists), independent of the Save Changes button above. */}
      <div className="mt-4 space-y-2 border-t border-surface-border pt-4">
        <label className="block text-sm font-medium text-navy/80">Receipt image</label>
        <input
          ref={imageFileInputRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={(e) => {
            const newFile = e.target.files?.[0];
            e.target.value = "";
            if (newFile) handleReplaceImage(newFile);
          }}
        />
        <div className="flex flex-wrap items-center gap-2">
          {payment?.imageKey ? (
            <>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                leftIcon={<Eye className="h-3.5 w-3.5" />}
                onClick={handleViewImage}
                loading={getPaymentImageUrl.isPending}
              >
                View
              </Button>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                leftIcon={<Upload className="h-3.5 w-3.5" />}
                onClick={() => imageFileInputRef.current?.click()}
                loading={uploadPaymentImage.isPending}
              >
                Replace
              </Button>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                leftIcon={<Trash2 className="h-3.5 w-3.5" />}
                onClick={handleRemoveImage}
                loading={deletePaymentImage.isPending}
                className="text-danger"
              >
                Remove
              </Button>
            </>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              leftIcon={<Paperclip className="h-3.5 w-3.5" />}
              onClick={() => imageFileInputRef.current?.click()}
              loading={uploadPaymentImage.isPending}
            >
              Attach image
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}

// ─── Void confirm modal ───────────────────────────────────────────────────────

function VoidConfirmModal({
  isOpen,
  onClose,
  onConfirm,
  invoiceNumber,
  isPending,
}: {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => void;
  invoiceNumber: string;
  isPending: boolean;
}) {
  // F3/F4: a void is a write: a WriteButton, disabled up front (with the shared line) while read-only.
  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Void invoice?"
      description={`Invoice ${invoiceNumber} will be marked as void. This action cannot be undone.`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          <WriteButton variant="danger" onClick={onConfirm} loading={isPending}>
            Void invoice
          </WriteButton>
        </>
      }
    >
      <p className="text-sm text-navy/70">
        Voiding this invoice will mark it as cancelled. No further payments can be recorded on it.
      </p>
    </Modal>
  );
}

// ─── Write-off modal ──────────────────────────────────────────────────────────

/** SA-1050: the usual reasons, one tap each. "Other" empties the text so the person writes their own. */
const WRITE_OFF_REASONS = ["Customer closed", "Bankrupt", "Disputed", "Can't reach them"] as const;

function WriteOffModal({
  isOpen,
  onClose,
  onConfirm,
  invoiceNumber,
  amount,
  isPending,
}: {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: (reason: string) => void;
  invoiceNumber: string;
  /** The balance still owed, already formatted: it is what the write-off takes off the books. */
  amount: string;
  isPending: boolean;
}) {
  const [reason, setReason] = React.useState("");
  const [error, setError] = React.useState("");
  const reasonRef = React.useRef<HTMLTextAreaElement>(null);

  React.useEffect(() => {
    if (isOpen) {
      setReason("");
      setError("");
    }
  }, [isOpen]);

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!reason.trim()) {
      setError("Please provide a reason for writing off this invoice.");
      return;
    }
    setError("");
    onConfirm(reason.trim());
  }

  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Write off invoice"
      description={`Mark invoice ${invoiceNumber} as uncollectible (bad debt).`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          <Button variant="danger" type="submit" form="write-off-form" loading={isPending}>
            Write off
          </Button>
        </>
      }
    >
      <form id="write-off-form" onSubmit={handleSubmit} className="space-y-3">
        <div className="flex items-start gap-2 rounded-lg bg-yellow-50 p-3">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-yellow-600" />
          <p className="text-sm text-yellow-800">
            Writing off an invoice marks the remaining balance as uncollectible. This action cannot
            be undone.
          </p>
        </div>
        <p className="text-sm text-navy">
          Amount written off:{" "}
          <span data-testid="write-off-amount" className="money font-semibold">
            {amount}
          </span>
        </p>
        <div>
          <label
            htmlFor="write-off-reason"
            className="mb-1.5 block text-sm font-medium text-navy/80"
          >
            Reason *
          </label>
          <div className="mb-2 flex flex-wrap gap-2">
            {[...WRITE_OFF_REASONS, "Other"].map((label) => (
              <button
                key={label}
                type="button"
                aria-pressed={reason === label}
                onClick={() => {
                  setError("");
                  if (label === "Other") {
                    setReason("");
                    reasonRef.current?.focus();
                  } else {
                    setReason(label);
                  }
                }}
                className={cn(
                  "min-h-11 rounded-full border px-3 text-sm font-medium transition-colors",
                  reason === label
                    ? "border-brand-500 bg-brand-50 text-brand-700"
                    : "border-surface-border bg-white text-navy hover:bg-surface-raised",
                )}
              >
                {label}
              </button>
            ))}
          </div>
          <textarea
            id="write-off-reason"
            ref={reasonRef}
            rows={3}
            placeholder="e.g. Customer declared bankruptcy, debt too old to collect…"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            className={cn(
              "w-full resize-none rounded-lg border bg-white px-3 py-2 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500",
              error ? "border-danger" : "border-surface-border",
            )}
          />
          {error && <p className="mt-1 text-xs text-danger">{error}</p>}
        </div>
      </form>
    </Modal>
  );
}

// ─── Mark check bounced (NSF) modal ───────────────────────────────────────────

function MarkBouncedModal({
  isOpen,
  onClose,
  onConfirm,
  amount,
  isPending,
}: {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: (nsfFeeAmount: number) => void;
  amount: number;
  isPending: boolean;
}) {
  const [fee, setFee] = React.useState("");

  React.useEffect(() => {
    if (isOpen) setFee("");
  }, [isOpen]);

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const parsed = parseFloat(fee);
    onConfirm(!fee || isNaN(parsed) || parsed < 0 ? 0 : parsed);
  }

  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Mark Check as Bounced?"
      description={`This check for ${fmt(amount)} will be voided (NSF) and the invoice balance will re-open.`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          <Button variant="danger" type="submit" form="mark-bounced-form" loading={isPending}>
            Mark Bounced
          </Button>
        </>
      }
    >
      <form id="mark-bounced-form" onSubmit={handleSubmit} className="space-y-3">
        <div className="flex items-start gap-2 rounded-lg bg-danger/5 p-3">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-danger" />
          <p className="text-sm text-danger">
            This payment will be voided and no longer counts toward the paid amount. This action
            cannot be undone.
          </p>
        </div>
        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy/80">
            NSF Fee ($, optional)
          </label>
          <input
            type="number"
            step="0.01"
            min="0"
            placeholder="0.00"
            value={fee}
            onChange={(e) => setFee(e.target.value)}
            className="h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
          <p className="mt-1 text-xs text-navy/70">
            Adds a non-taxable fee line to the invoice for the returned-check charge.
          </p>
        </div>
      </form>
    </Modal>
  );
}

// ─── Send-blocked recovery modal (no email on file / email send failed) ───────

function NoEmailModal({
  reason,
  onClose,
  customerName,
  onMarkSent,
  onDownload,
  onPrint,
  isPending,
}: {
  reason: null | { kind: "no-email" } | { kind: "send-failed"; message: string };
  onClose: () => void;
  customerName: string;
  onMarkSent: () => void;
  onDownload: () => void;
  onPrint: () => void;
  isPending: boolean;
}) {
  const sendFailed = reason?.kind === "send-failed";
  return (
    <Modal
      open={reason !== null}
      onClose={onClose}
      title={sendFailed ? "Email failed — invoice not sent" : "No email on file"}
      description={
        sendFailed
          ? `${reason.message} You can download or print the invoice to deliver it another way, and mark it as sent to update its status.`
          : `${customerName} has no email address saved. You can download or print the invoice to send it manually, or mark it as sent to update its status.`
      }
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          <Button
            variant="secondary"
            leftIcon={<Printer className="h-4 w-4" />}
            onClick={onPrint}
            disabled={isPending}
          >
            Print
          </Button>
          <Button
            variant="secondary"
            leftIcon={<Download className="h-4 w-4" />}
            onClick={onDownload}
            disabled={isPending}
          >
            Download PDF
          </Button>
          <Button variant="primary" onClick={onMarkSent} loading={isPending}>
            Mark as Sent
          </Button>
        </>
      }
    >
      <p className="text-sm text-navy/70">
        {sendFailed
          ? "Marking as sent only updates the invoice status — no email goes out."
          : "Add an email address to this customer's profile to send invoices by email in the future."}
      </p>
    </Modal>
  );
}

// ─── Action Toolbar Dropdown ──────────────────────────────────────────────────

function DropdownMenu({
  trigger,
  items,
}: {
  trigger: React.ReactNode;
  items: Array<{
    label: string;
    onClick: () => void;
    disabled?: boolean;
    danger?: boolean;
    hint?: string;
  }>;
}) {
  const [open, setOpen] = React.useState(false);
  const ref = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    function handle(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", handle);
    return () => document.removeEventListener("mousedown", handle);
  }, []);

  return (
    <div ref={ref} className="relative">
      <div onClick={() => setOpen((v) => !v)}>{trigger}</div>
      {open && (
        <div className="absolute right-0 top-full z-50 mt-1 min-w-[160px] max-w-[18rem] overflow-hidden rounded-lg border border-surface-border bg-white shadow-dropdown">
          {items.map((item, i) => (
            <button
              key={i}
              onClick={() => {
                item.onClick();
                setOpen(false);
              }}
              disabled={item.disabled}
              className={cn(
                "flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm transition-colors",
                item.hint && "items-start",
                item.disabled
                  ? "cursor-not-allowed text-navy/30"
                  : item.danger
                    ? "text-danger hover:bg-danger/5"
                    : "text-navy hover:bg-surface-raised",
              )}
            >
              {item.hint ? (
                <span className="flex flex-col gap-0.5">
                  {item.label}
                  <span className="whitespace-normal text-xs text-navy/70">{item.hint}</span>
                </span>
              ) : (
                item.label
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function InvoiceDetailPage() {
  const readOnlyGate = useReadOnlyGate();
  const params = useParams();
  const id = params.id as string;
  const router = useRouter();
  // IF-2.13: the history read needs FINANCE or ORDERS; with both off the row is not offered.
  const deniedGroups = useDeniedGroups();
  const revisionRowAllowed = !(deniedGroups.includes("FINANCE") && deniedGroups.includes("ORDERS"));
  const savedIssued = useSearchParams()?.get("saved") === "issued"; // IF-2.13: just saved an issued edit
  const { setTitle } = usePageTitle();
  const { toast } = useToast();

  const { data: invoice, isLoading, isError } = useInvoice(id);
  // Sourced from the invoice payload, NOT useInvoiceSettings(): /settings/invoice
  // is operator-only, and CUSTOMER-role users view this same document — the very
  // audience the tenant is hiding the struck-through original price from.
  const hideOriginal = invoice?.hideOriginalPrice === true;
  const sendInvoice = useSendInvoice({ localErrorToast: isSendOutOfStep });
  const sendInvoiceEmail = useSendInvoiceEmail({ localErrorToast: isSendOutOfStep });
  const sendInvoiceReminder = useSendInvoiceReminder();
  const credit = useCreditLimitGuard(invoice?.customer?.id); // C-2: a send refused for credit
  const voidInvoice = useVoidInvoice({ localErrorToast: true });
  const reopenInvoice = useReopenInvoice();
  const recordPayment = useRecordInvoicePayment();
  const { duplicate: duplicateInvoice, dialog: duplicateDialog } = useDuplicateInvoiceAction();
  const writeOffInvoice = useWriteOffInvoice();
  const updatePayment = useUpdateInvoicePayment();
  const deletePayment = useDeleteInvoicePayment();
  const uploadPaymentImage = useUploadPaymentImage();
  const getPaymentImageUrl = useGetPaymentImageUrl();
  const downloadPdf = useDownloadInvoicePdf();
  const printInvoice = usePrintInvoice();
  const revertToDraft = useRevertInvoiceToDraft();
  const unvoid = useUnvoidInvoice();
  const rw = useRestrictionWarningRetry(); // row 460: an unvoid re-sells the whole invoice, so staff may be warned
  const updateShipment = useUpdateInvoiceShipment();
  const updateTerms = useUpdateInvoiceTerms();
  const setCheckStatus = useSetCheckStatus();
  const unapplyCreditNote = useUnapplyCreditNote();
  const { user } = useAuth();
  // REG-B1: the API refuses every invoice write for a non-staff role; the web renders none of the controls.
  // SUPER_ADMIN satisfies OPERATOR in RolesGuard, so a raw platform session keeps the staff controls.
  const isStaff = seesStaffControls(user?.role);
  const tenantDay = useTenantToday(isStaff); // W-1470 PR-3: the header badge's day count (staff only read /settings)
  const invoiceCc = useInvoiceCc({ enabled: isStaff }); // IF-8b: only staff read /settings (a customer viewing this page does not)
  const stampZone = useTenantTimeZone(seesHandOverStamp(user?.role)); // row 342: the hand-over time
  // The draft's wording follows the ORDER first (a PICKUP order is handed over at a mixed business too), then a
  // store-only business, which is POS-forced and never delivers. null = not known yet: neither moment is claimed.
  const { capability: fulfilmentCapability } = useCounterSaleGate();
  const orderStoreOnly: boolean | null =
    invoice?.order?.fulfillPath === "PICKUP"
      ? true
      : fulfilmentCapability == null
        ? null
        : isStoreOnly(fulfilmentCapability);

  const [isPaymentOpen, setIsPaymentOpen] = React.useState(false);
  // W-1503 H-3w: "Record again" fills the form from a voided row; cleared whenever the form closes.
  const [paymentPrefill, setPaymentPrefill] = React.useState<Partial<PaymentFormState> | null>(
    null,
  );
  React.useEffect(() => {
    if (!isPaymentOpen) setPaymentPrefill(null);
  }, [isPaymentOpen]);
  // SA-824: one Idempotency-Key per open, kept across a Cancel -> reopen while the outcome is unknown
  const keyScope = paymentKeyScope.invoice(id);
  const paymentKey = usePaymentSubmitKey(isPaymentOpen, keyScope);
  const [isAdvanceOpen, setIsAdvanceOpen] = React.useState(false);
  // SA-824: an unknown outcome offers "Check payment status"; found closes like a 2xx, and attaches the
  // selected proof photo to the found payment (the same upload the 2xx path runs).
  const paymentStatus = usePaymentStatusCheck(
    paymentKey,
    async (payment) => {
      const photo = await finishFoundPayment<File>(keyScope, payment, (paymentId, file) =>
        uploadPaymentImage.mutateAsync({ paymentId, file }),
      );
      setIsPaymentOpen(false);
      toast(
        photo === "later"
          ? { title: PAYMENT_PHOTO_LATER_COPY, variant: "info" }
          : { title: PAYMENT_STATUS_COPY.recorded, variant: "success" },
      );
      if (photo === "failed") {
        toast({
          title: "Payment saved, image upload failed",
          description: "You can attach it later from Payment History.",
          variant: "error",
        });
      }
    },
    isPaymentOpen,
  );
  // Payment row whose "Remove credit" was clicked — confirm before un-applying.
  const [removingCreditPayment, setRemovingCreditPayment] = React.useState<InvoicePayment | null>(
    null,
  );
  const [showAdjustPanel, setShowAdjustPanel] = React.useState(false);
  const [isVoidOpen, setIsVoidOpen] = React.useState(false);
  const [isReopenOpen, setIsReopenOpen] = React.useState(false);
  const [isWriteOffOpen, setIsWriteOffOpen] = React.useState(false);
  const [isEditTermsOpen, setIsEditTermsOpen] = React.useState(false);
  const [isRevertToDraftOpen, setIsRevertToDraftOpen] = React.useState(false);
  const [isUnvoidOpen, setIsUnvoidOpen] = React.useState(false);
  // Why the email path is blocked: no usable address on file, or the server refused
  // the send (EMAIL_SEND_FAILED). Either way the operator gets the same recovery
  // modal — Mark as Sent / Download / Print — instead of a dead-end toast that
  // leaves the invoice stuck in DRAFT (and payments locked).
  const [sendBlocked, setSendBlocked] = React.useState<
    null | { kind: "no-email" } | { kind: "send-failed"; message: string }
  >(null);
  const [editingPayment, setEditingPayment] = React.useState<InvoicePayment | null>(null);
  const [deletingPayment, setDeletingPayment] = React.useState<InvoicePayment | null>(null);
  const [bouncingPayment, setBouncingPayment] = React.useState<InvoicePayment | null>(null);
  // Explicit Draft/Final PDF-stage override; null = follow the smart default.
  const [pdfVariantOverride, setPdfVariant] = React.useState<InvoicePdfVariant | null>(null);
  // Floating "View order" preview popup.
  const [orderPreviewOpen, setOrderPreviewOpen] = React.useState(false);

  React.useEffect(() => {
    if (invoice) setTitle(invoice.invoiceNumber);
  }, [invoice, setTitle]);

  // Regulated SEPARATE_SECTION grouping (T1-16#1): lines whose tracked category is
  // treated as SEPARATE_SECTION are pulled out of the flat list and rendered under
  // a category heading within this same invoice. Everything else (standard +
  // LINE_TAX regulated) stays inline. Display-only — line data/totals unchanged.
  const { data: invTrackedCategories } = useTrackedCategories(
    { active: true },
    { enabled: !!invoice },
  );
  const invCategoryById = React.useMemo(
    () => new Map((invTrackedCategories ?? []).map((c) => [c.id, c])),
    [invTrackedCategories],
  );
  // CQ-03 / row 398: the levy is its own named charge under Tax (one hook, one pricing helper, every staff screen).
  const taxSplit = useInvoiceTaxSplit(invoice, !!invoice);
  // SA-1029: the Per piece column shows only when a today-layout line has a per-piece price.
  const showPerPiece = showPerPieceColumn(invoice?.items, { hide: invoice?.hidePerPiece === true });
  const sectionedRows = React.useMemo(() => {
    const its = invoice?.items ?? [];
    // W-1485 R8: a grouped invoice prints category headings over its stored order; its regulated heading is already in
    // the label, so the tracked-category sectioning below is skipped (no line twice).
    const byCategory = invoiceLineSections(its, invoice?.lineGrouping, invoice?.subtotal);
    if (byCategory) return { rows: byCategory, grouped: true };
    const inline: typeof its = [];
    const sections = new Map<string, { name: string; items: typeof its }>();
    for (const it of its) {
      const cat = it.trackedCategoryId ? invCategoryById.get(it.trackedCategoryId) : undefined;
      if (cat && cat.invoiceTreatment === "SEPARATE_SECTION") {
        const s = sections.get(cat.id) ?? { name: cat.name, items: [] };
        s.items.push(it);
        sections.set(cat.id, s);
      } else {
        inline.push(it);
      }
    }
    const rows: Array<
      { kind: "heading"; label: string } | { kind: "item"; item: (typeof its)[number] }
    > = inline.map((item) => ({ kind: "item", item }));
    for (const s of Array.from(sections.values()).sort((a, b) => a.name.localeCompare(b.name))) {
      rows.push({ kind: "heading", label: s.name });
      for (const item of s.items) rows.push({ kind: "item", item });
    }
    return { rows, grouped: false };
  }, [invoice, invCategoryById]);

  if (isLoading) {
    return (
      <div className="flex items-center justify-center p-12">
        <Loader2 className="h-8 w-8 animate-spin text-navy/70" />
      </div>
    );
  }

  if (isError || !invoice) {
    return (
      <div className="flex flex-col items-center gap-4 p-12 text-center">
        <p className="text-base font-medium text-navy">Invoice not found.</p>
        <Button variant="secondary" href="/invoices">
          Back to Invoices
        </Button>
      </div>
    );
  }

  const total = Number(invoice.total);
  const payments: InvoicePayment[] = invoice.payments ?? [];
  // F03/R1: only CONFIRMED payments count toward the paid amount. VOID rows
  // (manually voided OR bounced checks — P5-12) don't, and neither do DRAFT
  // (unconfirmed) ones: the balance a bounce re-opens is the same balance an
  // unconfirmed row must never close. Prefer the server's own paidAmount /
  // balanceDue (invoices.service findOne, CONFIRMED_PAYMENT basis) so this page
  // agrees to the cent with the invoices list, the PDF and the emails; the
  // local sum is only a fallback for a payload that carries neither. The
  // `payments` array itself stays unfiltered — Payment History must keep
  // showing DRAFT rows so DraftPaymentBadge can mark them.
  // B421: confirmed but non-cash — a credit note or advance applied to this
  // invoice reduces balanceDue but must never render as "Paid"/cash received.
  // The shared helper's field is `totalPaid`; this DTO's is `paidAmount`.
  const {
    cash: amountPaid,
    creditApplied,
    advanceApplied,
  } = resolveConfirmedAmounts(
    {
      totalPaid: invoice.paidAmount,
      creditApplied: invoice.creditApplied,
      advanceApplied: invoice.advanceApplied,
    },
    payments,
  );
  const status = invoice.status;
  const twoFact = // W-1470 PR-3: badge + ribbon; a read without the server's two figures keeps the stored word
    invoice.balanceDue != null && invoice.isOverdue != null
      ? {
          ...invoice,
          balanceDue: invoice.balanceDue,
          isOverdue: invoice.isOverdue,
          dueDate: invoice.dueDate,
          tenantDay,
        }
      : undefined;
  const facts = invoiceDetailFacts(status, isStaff ? twoFact : undefined); // W-1470 PR2: banner state + red due date
  // CQ-26: a counter sale paid at the till has no terms or due date to show (display only; stored values untouched).
  const showTerms = !isPaidAtSale(invoice);
  // ...and the "Terms & Conditions" row that falls back to the same payment terms text ("Net 30")
  const termsAndConditions = termsAndConditionsToShow(
    invoice as Parameters<typeof termsAndConditionsToShow>[0],
  );

  // Draft/Final invoice-PDF stage. Default: DRAFT while it's still the
  // pre-delivery proforma; FINAL once the order is delivered or the invoice is
  // issued. The operator can flip it and print/download/email either version
  // at any time (`pdfVariantOverride`).
  const defaultPdfVariant: InvoicePdfVariant = deriveInvoiceVariant(invoice);
  const pdfVariant: InvoicePdfVariant = pdfVariantOverride ?? defaultPdfVariant;
  const balanceDue =
    invoice.balanceDue != null
      ? Number(invoice.balanceDue)
      : status === "VOID" || status === "WRITTEN_OFF"
        ? 0
        : Math.max(0, total - amountPaid - creditApplied - advanceApplied);
  const discount = Number(invoice.discount ?? 0);
  const shippingFee = Number(invoice.shippingFee ?? 0);

  // The order-linked DRAFT that mirrors an un-delivered order: it auto-syncs to
  // the order and can't be edited or sent until the order is delivered. Edit the
  // order, not the invoice.
  const isPendingMirror = isPendingMirrorInvoice({ ...invoice, status });
  const sendStateLine = invoiceSendStateLine(invoice.sendState); // #2088: "Emailed Oct 2 to x. Modified since."

  const canRecordPayment = isOpenInvoiceStatus(status);
  const canWriteOff = isOpenInvoiceStatus(status);
  const canVoid = status !== "PAID" && status !== "VOID" && status !== "WRITTEN_OFF";

  // REG-B1: what a non-staff (customer) session reads instead of the staff "What's next" banner.
  const customerDueLine: string | null =
    status === "OVERDUE"
      ? `Overdue · balance ${fmt(balanceDue)}${
          invoice.dueDate ? ` · was due ${fmtCalendarDate(invoice.dueDate)}` : ""
        }`
      : canRecordPayment
        ? invoice.dueDate
          ? `Due ${fmtCalendarDate(invoice.dueDate)} · balance ${fmt(balanceDue)}`
          : `Balance ${fmt(balanceDue)}`
        : status === "PAID"
          ? "Paid in full"
          : null;

  // ── Action handlers ─────────────────────────────────────────────────────────

  // IF-2.13: only an issued invoice on a tenant with the switch on gets the new Edit door; off, the screen is as before.
  const issuedEditOn = isStaff && status !== "DRAFT" && invoice.issuedEditOn === true;
  const handleSend = (ccRemove?: string[]) => {
    // An import sentinel (`…@imported.local` / `…@placeholder.local`) is not a real
    // inbox — treat it as "no email on file" so the operator gets the Mark-as-Sent
    // path instead of a send that can only fail.
    const rawEmail = invoice.customer?.email;
    const customerEmail = rawEmail && !isInternalEmail(rawEmail) ? rawEmail : undefined;
    if (!customerEmail) {
      setSendBlocked({ kind: "no-email" });
      return;
    }
    sendInvoiceEmail.mutate(
      { id: invoice.id, email: customerEmail, variant: pdfVariant, ccRemove },
      {
        onSuccess: (res) => {
          // Resend rescued a tenant-SMTP failure — this is still a success (the
          // invoice went out), but the operator needs to know their OWN mail is
          // broken and that the From address silently changed. Distinct from the
          // plain success toast, and never buried as a footnote.
          if (res.warning) {
            toast({
              title: `${pdfVariant === "draft" ? "Draft" : "Final"} invoice emailed`,
              description: withCcNote(
                withCopyNote(
                  `Sent via RouteFlow's mail service${
                    res.fromAddress ? ` (from ${res.fromAddress})` : ""
                  } — your own email couldn't send: ${res.warning}.`,
                  res.copiedTo,
                ),
                res.ccTo,
              ),
              variant: "warning",
            });
            return;
          }
          toast({
            title: `${pdfVariant === "draft" ? "Draft" : "Final"} invoice emailed`,
            description: withCcNote(withCopyNote(`Sent to ${res.sentTo}.`, res.copiedTo), res.ccTo),
            variant: "success",
          });
        },
        onError: (e: any) => {
          if (credit.caught(e)) return;
          if (isSendOutOfStep(e)) return toast(sendOutOfStepToast());
          // R5: the API now refuses to claim "sent" when email isn't set up / the send
          // failed. On EMAIL_NOT_CONFIGURED, take the operator straight to Email settings.
          const code = e?.response?.data?.code;
          const description = e?.response?.data?.message || e.message;
          if (code === "EMAIL_NOT_CONFIGURED") {
            // Email settings are admin-only (Perms PR1): an operator is told who can fix it instead.
            if (!isAccountAdmin(user)) {
              toast({
                title: "Email isn't set up yet",
                description: "Ask an account admin to set up email.",
                variant: "error",
              });
              return;
            }
            toast({
              title: "Email isn't set up yet",
              description: "Opening Email settings so you can configure it…",
              variant: "error",
            });
            router.push("/settings?tab=email");
            return;
          }
          if (code === "EMAIL_SEND_FAILED") {
            // The invoice is still DRAFT (R5 honesty). Offer Mark as Sent so a broken
            // mail transport can't leave the invoice stuck and payments locked.
            setSendBlocked({ kind: "send-failed", message: description });
            return;
          }
          toast({ title: "Failed to send email", description, variant: "error" });
        },
      },
    );
  };

  const handleMarkAsSent = () => {
    sendInvoice.mutate(invoice.id, {
      onSuccess: () => {
        setSendBlocked(null);
        toast({
          title: "Invoice marked as sent",
          description: "Status updated — no email was sent.",
          variant: "success",
        });
      },
      onError: (e) => {
        if (credit.caught(e)) return setSendBlocked(null);
        if (isSendOutOfStep(e)) return toast(sendOutOfStepToast());
        toast({ title: "Failed", description: e.message, variant: "error" });
      },
    });
  };

  const handlePrint = () => void printInvoice.print(invoice.id, { variant: pdfVariant });

  const handleReminder = () => {
    // Import sentinels count as "no email" — they aren't real inboxes.
    const rawReminderEmail = invoice.customer?.email;
    const customerEmail =
      rawReminderEmail && !isInternalEmail(rawReminderEmail) ? rawReminderEmail : undefined;
    if (!customerEmail) {
      toast({
        title: "No email on file",
        description: "Add an email address to this customer first.",
        variant: "error",
      });
      return;
    }
    sendInvoiceReminder.mutate(
      { id: invoice.id, email: customerEmail },
      {
        onSuccess: (res) => {
          // Same disclosure as the send path — a reminder rescued by Resend must
          // not stay silent about the operator's own mail being broken, or the
          // warning would depend on which button they happened to press.
          if (res.warning) {
            toast({
              title: "Reminder sent",
              description: `Sent via RouteFlow's mail service${
                res.fromAddress ? ` (from ${res.fromAddress})` : ""
              } — your own email couldn't send: ${res.warning}.`,
              variant: "warning",
            });
            return;
          }
          toast({
            title: "Reminder sent",
            description: `Reminder emailed to ${res.sentTo}.`,
            variant: "success",
          });
        },
        onError: (e: any) =>
          toast({
            title: "Failed to send reminder",
            description: e?.response?.data?.message || e.message,
            variant: "error",
          }),
      },
    );
  };

  const handleVoid = () => {
    voidInvoice.mutate(invoice.id, {
      onSuccess: () => {
        setIsVoidOpen(false);
        toast({
          title: "Invoice voided",
          description: `Invoice ${invoice.invoiceNumber} has been voided.`,
          variant: "info",
        });
      },
      onError: (err: any) => {
        // The server explains exactly what's in the way (e.g. "$80.00 in
        // cash/check/card payments — reverse or refund those first"). Swallowing
        // it behind "Please try again" left the operator with no way forward.
        toast(voidFailureToast(err, (href) => router.push(href)));
      },
    });
  };

  const handleReopen = () => {
    reopenInvoice.mutate(invoice.id, {
      onSuccess: () => {
        setIsReopenOpen(false);
        toast({
          title: "Invoice reopened",
          description: `Invoice ${invoice.invoiceNumber} has been reopened.`,
          variant: "success",
        });
      },
      onError: () => {
        toast({
          title: "Failed to reopen invoice",
          description: "Please try again.",
          variant: "error",
        });
      },
    });
  };

  const handleWriteOff = (reason: string) => {
    writeOffInvoice.mutate(
      { id: invoice.id, reason },
      {
        onSuccess: () => {
          setIsWriteOffOpen(false);
          toast({
            title: "Invoice written off",
            description: `Invoice ${invoice.invoiceNumber} marked as written off.`,
            variant: "info",
          });
        },
        onError: (err: any) => {
          toast({
            title: "Failed to write off invoice",
            description: err?.response?.data?.message ?? "Please try again.",
            variant: "error",
          });
        },
      },
    );
  };

  const handleRecordPayment = (data: PaymentFormState, file: File | null, recordAnyway = false) => {
    if (paymentKey.hasUnknown()) return; // SA-824: the status check comes before any new attempt
    rememberPaymentProof(keyScope, file); // so a status check that finds the payment can attach it
    recordPayment.mutate(
      {
        id: invoice.id,
        method: data.method,
        amount: parseFloat(data.amount),
        paidAt: data.paidAt || undefined,
        settledAt: data.settledAt || undefined,
        reference: data.reference.trim() || undefined,
        notes: data.notes.trim() || undefined,
        submitKey: paymentKey,
        ...(recordAnyway ? { recordAnyway: true } : {}),
      },
      {
        onSuccess: (updated) => {
          forgetPaymentProof(keyScope);
          setIsPaymentOpen(false);
          toast({
            title: "Payment recorded",
            description: `Payment of ${fmt(parseFloat(data.amount))} recorded.`,
            variant: "success",
          });
          // Best-effort: the payment is already recorded — an image-upload
          // failure must never look like the payment itself failed.
          if (file && updated.createdPaymentId) {
            uploadPaymentImage.mutate(
              { paymentId: updated.createdPaymentId, file },
              {
                onError: () => {
                  toast({
                    title: "Payment saved, image upload failed",
                    description: "You can attach it later from Payment History.",
                    variant: "error",
                  });
                },
              },
            );
          }
        },
        onError: (err: any) => {
          // Row 498: a duplicate reference names the existing payment; staff may "Record anyway".
          if (
            toastDuplicatePaymentRef(err, toast, user?.role, () =>
              handleRecordPayment(data, file, true),
            )
          )
            return;
          toast({
            title: "Failed to record payment",
            description:
              paymentKeyRefusalCopy(err) ??
              dayClosedCopy(err) ??
              err?.response?.data?.message ??
              "Please try again.",
            variant: "error",
          });
        },
      },
    );
  };

  const handleViewPaymentImage = (paymentId: string) => {
    getPaymentImageUrl.mutate(paymentId, {
      onSuccess: (res) => window.open(res.url, "_blank", "noopener,noreferrer"),
      onError: () => toast({ title: "Failed to load image", variant: "error" }),
    });
  };

  const handleSavePayment = (data: PaymentFormState, recordAnyway = false) => {
    if (!editingPayment) return;
    const body = {
      invoiceId: invoice.id,
      paymentId: editingPayment.id,
      method: data.method,
      amount: parseFloat(data.amount),
      paidAt: data.paidAt || undefined,
      // Explicit null so emptying the field clears the stored bank date.
      settledAt: data.settledAt || null,
      // W-663: an emptied field is sent as null so the server clears it (as settledAt); undefined kept the old value
      reference: data.reference.trim() || null,
      notes: data.notes.trim() || null,
    };
    updatePayment.mutate(
      recordAnyway ? withRecordAnyway(body) : body, // W-718: the resend is the SAME body plus the flag
      {
        onSuccess: () => {
          setEditingPayment(null);
          toast({ title: "Payment updated", variant: "success" });
        },
        onError: (err: any) => {
          // W-718: an edit onto a used reference names the existing payment; staff may "Record anyway".
          if (toastDuplicatePaymentRef(err, toast, user?.role, () => handleSavePayment(data, true)))
            return;
          toast({
            title: "Failed to update payment",
            description: dayClosedCopy(err) ?? err?.response?.data?.message ?? "Please try again.",
            variant: "error",
          });
        },
      },
    );
  };

  // W-769: the flagged unconfirmed row's Void is the EXISTING payment PATCH with status VOID (amount and method kept: the DTO needs them)
  const handleVoidPayment = (pmt: InvoicePayment) => {
    updatePayment.mutate(
      {
        invoiceId: invoice.id,
        paymentId: pmt.id,
        method: pmt.method as SelectablePaymentMethod,
        amount: Number(pmt.amount),
        status: "VOID",
      },
      {
        onSuccess: () => toast({ title: "Payment voided", variant: "info" }),
        onError: (err: any) =>
          toast({
            title: "Couldn't void this payment",
            description: dayClosedCopy(err) ?? genericToastCopy(err),
            variant: "error",
          }),
      },
    );
  };

  const handleDeletePayment = () => {
    if (!deletingPayment) return;
    deletePayment.mutate(
      { invoiceId: invoice.id, paymentId: deletingPayment.id },
      {
        onSuccess: () => {
          setDeletingPayment(null);
          toast({ title: "Payment voided", variant: "info" });
        },
        onError: (err: any) => {
          toast({
            title: "Couldn't void this payment",
            description: dayClosedCopy(err) ?? genericToastCopy(err),
            variant: "error",
          });
        },
      },
    );
  };

  const handleSetCheckStatus = (paymentId: string, checkStatus: CheckStatus, nsfFeeAmount = 0) => {
    setCheckStatus.mutate(
      { invoiceId: invoice.id, paymentId, status: checkStatus, nsfFeeAmount },
      {
        onSuccess: () => {
          if (checkStatus === "BOUNCED") setBouncingPayment(null);
          toast({
            title:
              checkStatus === "BOUNCED"
                ? "Check marked as bounced"
                : `Check marked as ${checkStatus.toLowerCase()}`,
            variant: checkStatus === "BOUNCED" ? "info" : "success",
          });
        },
        onError: (err: any) => {
          toast({
            title: "Failed to update check status",
            description: dayClosedCopy(err) ?? err?.response?.data?.message ?? "Please try again.",
            variant: "error",
          });
        },
      },
    );
  };

  const handleRemoveCredit = () => {
    if (!removingCreditPayment) return;
    const cnInfo = creditNoteOf(removingCreditPayment);
    if (!cnInfo) {
      setRemovingCreditPayment(null);
      return;
    }
    unapplyCreditNote.mutate(
      { id: cnInfo.id, invoiceId: invoice.id },
      {
        onSuccess: () => {
          setRemovingCreditPayment(null);
          toast({
            title: "Credit removed",
            description: "The credit note's balance has been restored.",
            variant: "success",
          });
        },
        onError: (err: any) => {
          toast({
            title: "Failed to remove credit",
            description: err?.response?.data?.message ?? "Please try again.",
            variant: "error",
          });
        },
      },
    );
  };

  // B644: the SERVER duplicates (it copies each line's stored boxes/pieces/subtotal verbatim). The web
  // never rebuilds a line from { qty, unitPrice }: qty is in base pieces, a boxed line's unitPrice is per
  // box, so that rebuild billed 6 boxes of 12 at $40 ($240) as 72 x $40 = $2,880.
  const handleDuplicate = () => duplicateInvoice(invoice.id);

  const handleUpdateTerms = (fields: EditTermsFields) => {
    updateTerms.mutate(
      { id: invoice.id, ...fields },
      {
        onSuccess: () => {
          toast({ title: "Terms updated", variant: "success" });
          setIsEditTermsOpen(false);
        },
        onError: (err: any) => {
          toast({
            title: "Failed to update terms",
            description: editTermsErrorCopy(err),
            variant: "error",
          });
        },
      },
    );
  };

  const handleDownloadPdf = () => {
    downloadPdf.mutate(
      { id: invoice.id, variant: pdfVariant },
      {
        onSuccess: ({ blob }) => {
          // Trigger the download via a same-origin blob URL — `window.open(url)`
          // can't be used here because the storage endpoint requires a JWT and a
          // top-level navigation has no token in localStorage scope.
          const blobUrl = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = blobUrl;
          a.download = `${invoice.invoiceNumber || invoice.id}-${pdfVariant}.pdf`;
          a.rel = "noopener noreferrer";
          document.body.appendChild(a);
          a.click();
          a.remove();
          // Revoke after the browser has had a chance to start the download.
          setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
        },
        onError: () => {
          toast({
            title: "Failed to generate PDF",
            description: "Please try again.",
            variant: "error",
          });
        },
      },
    );
  };

  // PR-2 / W-769: mirrors the server guard (invoices.service updatePayment -> assertEditFits) through the ONE pricing
  // helper: a PAID edit is real money, capped on CONFIRMED siblings only; an unconfirmed edit stays on capacity (a DRAFT
  // sibling reserves it). So the modal refuses exactly what the API would refuse.
  const editPaymentMax = editingPayment
    ? editPaymentCap(
        total,
        payments.filter((p) => p.id !== editingPayment.id),
        editingPayment.status,
      )
    : 0;

  return (
    <div className="space-y-4 p-6">
      {/* Back */}
      <Link
        href="/invoices"
        className="flex items-center gap-1.5 text-sm text-navy/70 hover:text-navy transition-colors"
      >
        <ArrowLeft className="h-4 w-4" />
        Invoices
      </Link>

      {/* Header row */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="font-mono text-xl font-semibold tracking-tight text-navy">
              {invoice.invoiceNumber}
            </h1>
            <InvoiceStatusBadge status={status} staff={isStaff} twoFact={twoFact} />
            {user?.role !== "CUSTOMER" && <ToCollectChip state={invoice.toCollect} />}
            <TenantInvoiceRevisionMarks
              revisedAt={invoice.revisedAt}
              overpaidBy={invoice.overpaidBy}
              orderId={invoice.orderId}
            />
          </div>
          <RevisedSendPrompt
            show={savedIssued && invoice.sendState?.state === "changedSinceSent"}
            sending={sendInvoiceEmail.isPending}
            onSend={handleSend}
            ccRecipients={invoiceCc.data?.recipients} // IF-8b: this send carries the CC list too (R-2042)
            to={invoice.customer?.email}
            ccPending={invoiceCc.isLoading}
            ccFailed={invoiceCc.isError}
            onCcRetry={() => void invoiceCc.refetch()}
            onNotNow={() => router.replace(`/invoices/${id}`)}
          />
          {isStaff && issuedEditOn && revisionRowAllowed && (
            <InvoiceRevisionHistory invoiceId={invoice.id} count={invoice.revisionCount ?? 0} />
          )}
          <p className="mt-1 text-sm text-navy/70">
            {invoice.customer?.businessName ?? "—"}
            {(invoice as any).orderNumber ? ` · from ${(invoice as any).orderNumber}` : ""} · issued{" "}
            {fmtCalendarDate(invoice.issueDate ?? invoice.createdAt)}
            {invoice.dueDate && showTerms ? ` · due ${fmtCalendarDate(invoice.dueDate)}` : ""}
          </p>
          {/* Row 342: where and by whom the linked order was handed over (staff reads only) */}
          {invoice.order ? (
            <div className="mt-0.5">
              <HandOverStamp order={invoice.order} role={user?.role} timeZone={stampZone} />
            </div>
          ) : null}
        </div>

        {/* Zoho-style action toolbar */}
        {isStaff && (
          <div className="flex flex-wrap items-center gap-1.5">
            {/* Pending mirror: this draft tracks an order not yet handed over or delivered. Edit is hidden
              and Send is locked with its reason beside it; the note below explains (edit the order). */}
            {/* Edit — only for a draft that isn't a pending mirror */}
            {status === "DRAFT" && !isPendingMirror && (
              <Button
                size="sm"
                variant="secondary"
                leftIcon={<Pencil className="h-3.5 w-3.5" />}
                href={`/invoices/${invoice.id}/edit`}
              >
                Edit
              </Button>
            )}
            {issuedEditOn && invoice.editAction === "EDIT" && (
              <Button
                size="sm"
                variant="secondary"
                leftIcon={<Pencil className="h-3.5 w-3.5" />}
                href={`/invoices/${invoice.id}/edit`}
              >
                Edit
              </Button>
            )}
            {issuedEditOn && invoice.editAction === "EDIT_ORDER" && (
              <Button
                size="sm"
                variant="secondary"
                leftIcon={<Pencil className="h-3.5 w-3.5" />}
                href={`/orders/${invoice.editBlocked?.orderId ?? invoice.orderId}?edit=invoice&invoice=${encodeURIComponent(invoice.invoiceNumber)}`}
              >
                Edit on order
              </Button>
            )}
            <UpdateFromOrderAction invoice={invoice} status={status} />
            {/* #2088: Send (DRAFT) / Email again (SENT/VIEWED/OVERDUE/PARTIAL/PAID), with the tracked state in the
              confirmation; a locked draft says why instead of hiding the action. Send reminder stays separate. */}
            {((status === "DRAFT" && !isPendingMirror) ||
              canEmailAgain(status) ||
              invoice.sendLocked) && (
              <EmailInvoiceAction
                sendState={invoice.sendState}
                sendLocked={invoice.sendLocked}
                lockedLabel={sendsAfterLabel(orderStoreOnly)}
                loading={sendInvoiceEmail.isPending || sendInvoice.isPending}
                onSend={handleSend}
                ccRecipients={invoiceCc.data?.recipients} // IF-8b: a business with a CC list is asked first
                to={invoice.customer?.email}
                ccPending={invoiceCc.isLoading} // R-1766: no send while the CC line is still loading
                ccFailed={invoiceCc.isError}
                onCcRetry={() => void invoiceCc.refetch()}
              />
            )}
            {canSendReminder({ status, balanceDue }) && (
              <Button
                size="sm"
                variant="secondary"
                leftIcon={<Send className="h-3.5 w-3.5" />}
                onClick={handleReminder}
                loading={sendInvoiceReminder.isPending}
              >
                Send reminder
              </Button>
            )}

            {/* B1372 K4.1: a preview of the printed / downloaded / emailed version; the invoice's own stage is the server's */}
            <InvoicePreviewToggle
              stage={defaultPdfVariant}
              preview={pdfVariant}
              onPreview={setPdfVariant}
            />

            {/* Print — always available */}
            <Button
              size="sm"
              variant="secondary"
              leftIcon={<Printer className="h-3.5 w-3.5" />}
              onClick={handlePrint}
              loading={printInvoice.printing}
            >
              Print
            </Button>

            {/* IF-6a: packing slip (to pack) from THIS invoice's own lines; hidden without ORDERS/DISPATCH */}
            <PackingSlipButton invoiceId={invoice.id} />

            {/* PDF Download — always available */}
            <Button
              size="sm"
              variant="secondary"
              leftIcon={<Download className="h-3.5 w-3.5" />}
              onClick={handleDownloadPdf}
              loading={downloadPdf.isPending}
            >
              PDF
            </Button>

            {/* Revert to draft — SENT/VIEWED/OVERDUE with no payment ROWS at all:
              revertInvoiceToDraft refuses on `invoicePayment.count > 0`, which
              counts DRAFT and VOID rows too. Gating on amountPaid (a CONFIRMED
              sum) would offer a button the server always rejects. */}
            {(status === "SENT" || status === "VIEWED" || status === "OVERDUE") &&
              payments.length === 0 && (
                <Button
                  size="sm"
                  variant="secondary"
                  leftIcon={<RotateCcw className="h-4 w-4" />}
                  onClick={() => setIsRevertToDraftOpen(true)}
                  loading={revertToDraft.isPending}
                >
                  Revert to draft
                </Button>
              )}

            {/* Unvoid — VOID invoices */}
            {status === "VOID" && (
              <Button
                size="sm"
                variant="secondary"
                leftIcon={<RotateCcw className="h-4 w-4" />}
                onClick={() => setIsUnvoidOpen(true)}
                loading={unvoid.isPending}
              >
                Unvoid
              </Button>
            )}

            {/* Record payment dropdown */}
            {canRecordPayment && readOnlyGate.readOnly && (
              <div>
                <button
                  type="button"
                  disabled
                  aria-describedby={readOnlyGate.hintId}
                  data-testid="record-payment-trigger"
                  className="flex items-center gap-1.5 rounded-lg border border-surface-border bg-white px-3 py-1.5 text-sm font-medium text-navy shadow-card opacity-50"
                >
                  <CreditCard className="h-3.5 w-3.5" />
                  Record payment
                </button>
                <ReadOnlyHint />
              </div>
            )}
            {canRecordPayment && !readOnlyGate.readOnly && (
              <DropdownMenu
                trigger={
                  <button
                    data-testid="record-payment-trigger"
                    className="flex items-center gap-1.5 rounded-lg border border-surface-border bg-white px-3 py-1.5 text-sm font-medium text-navy shadow-card transition-colors hover:bg-surface-raised"
                  >
                    <CreditCard className="h-3.5 w-3.5" />
                    Record payment
                    <ChevronDown className="h-3.5 w-3.5" />
                  </button>
                }
                items={[
                  {
                    label: "Record payment",
                    onClick: () => setIsPaymentOpen(true),
                    disabled: readOnlyGate.readOnly,
                  },
                  // B13: web had no way to apply a customer's advance-payment wallet balance —
                  // only mobile could. Same gate as Record payment; the server also refuses a
                  // settled/dead/forgiven invoice (CREDIT_NOT_APPLICABLE) regardless.
                  ...(invoice.customerId
                    ? [
                        {
                          label: "Apply advance",
                          onClick: () => setIsAdvanceOpen(true),
                          disabled: readOnlyGate.readOnly,
                        },
                      ]
                    : []),
                ]}
              />
            )}

            {/* B1660 PR-3c: credit against this invoice */}
            <GiveCreditAction invoice={invoice} readOnly={readOnlyGate.readOnly} />

            {/* Adjust prices — operator-only. Match backend gate exactly:
              PAID/VOID/WRITTEN_OFF reject with "Cannot adjust prices on a
              ${status} invoice. Issue a credit note instead." Hiding the
              button avoids the dead-click + invisible-toast UX where the
              panel opens, the user clicks Apply, and the success/error
              toast gets covered by the install prompt or other corner UI. */}
            {status !== "VOID" &&
              status !== "WRITTEN_OFF" &&
              status !== "PAID" &&
              !isPendingMirror && (
                <Button
                  size="sm"
                  variant="secondary"
                  leftIcon={<SlidersHorizontal className="h-3.5 w-3.5" />}
                  onClick={() => setShowAdjustPanel((v) => !v)}
                >
                  Adjust prices
                </Button>
              )}

            {/* More actions (...) */}
            <DropdownMenu
              trigger={
                <button
                  title="More actions"
                  className={cn(
                    TAP_TARGET,
                    "rounded-lg border border-surface-border bg-white shadow-card transition-colors hover:bg-surface-raised",
                  )}
                >
                  <MoreHorizontal className="h-4 w-4 text-navy/70" />
                </button>
              }
              items={[
                { label: "Duplicate", onClick: handleDuplicate },
                ...(issuedEditOn && !invoice.editAction && invoice.editBlocked
                  ? [
                      {
                        label: "Edit invoice",
                        onClick: () => undefined,
                        disabled: true,
                        hint: invoiceEditRefusalCopy(invoice.editBlocked.reason),
                      },
                    ]
                  : []),
                {
                  // WP3: narrow post-issue correction of dueDate/paymentTermsLabel/
                  // reference/subject only — blocked exactly where the API blocks it.
                  label: "Edit terms",
                  onClick: () => setIsEditTermsOpen(true),
                  disabled: status === "VOID" || status === "WRITTEN_OFF",
                },
                {
                  label: "Reopen invoice",
                  onClick: () => setIsReopenOpen(true),
                  disabled: status !== "PAID",
                },
                {
                  label: "Void invoice",
                  onClick: () => setIsVoidOpen(true),
                  danger: true,
                  disabled: !canVoid || readOnlyGate.readOnly,
                },
                // SA-1050: moved here from the Record payment dropdown (a loss is not a way to be paid). Offered on
                // an open invoice; read-only keeps it in the menu but disabled, like the other writes. The server
                // still refuses anything that is not an open invoice.
                ...(canRecordPayment
                  ? [
                      {
                        label: "Write off",
                        onClick: () => setIsWriteOffOpen(true),
                        danger: true,
                        disabled: readOnlyGate.readOnly,
                      },
                    ]
                  : []),
              ]}
            />
          </div>
        )}
      </div>

      {isStaff && sendStateLine && (
        <p data-testid="invoice-send-state-line" className="text-xs font-medium text-navy/60">
          {sendStateLine}
        </p>
      )}

      {/* Write-off reason banner */}
      {status === "WRITTEN_OFF" && invoice.writeOffReason && (
        <div className="flex items-start gap-2 rounded-lg border border-stone-200 bg-stone-50 px-4 py-3">
          <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-stone-500" />
          <div className="text-sm text-stone-700">
            <span className="font-medium">Written off {fmtDate(invoice.writtenOffAt)}:</span>{" "}
            {invoice.writeOffReason}
          </div>
        </div>
      )}

      {/* Row 616: a Stripe refund/dispute flag written to the staff-only internal notes. */}
      <ReviewFlagNotice notes={invoice.internalNotes} role={user?.role} />

      {/* What's Next guidance banner */}
      {isStaff ? (
        <div data-testid="whats-next-banner" data-state={facts.state.toLowerCase()}>
          <WhatsNextBanner
            state={facts.state}
            lateBy={facts.lateBy}
            partial={facts.partial}
            onRecordPayment={() => setIsPaymentOpen(true)}
          />
        </div>
      ) : user?.role === "CUSTOMER" && customerDueLine ? (
        <p className="text-sm text-muted-foreground" data-testid="customer-due-line">
          {customerDueLine}
        </p>
      ) : null}

      {/* Pending mirror: explain that the invoice tracks the order until delivery. */}
      {isPendingMirror && (
        <div className="flex items-start gap-3 rounded-lg border border-brand-200 bg-brand-50 px-4 py-3">
          <Info className="mt-0.5 h-5 w-5 shrink-0 text-brand-600" />
          <div className="text-sm text-navy/80">
            This invoice follows{" "}
            <Link
              href={`/orders/${invoice.orderId}`}
              className="font-semibold text-brand-700 hover:underline"
            >
              order #{invoice.order?.orderNumber ?? ""}
            </Link>
            {pendingMirrorBannerTail(orderStoreOnly)}
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
        {/* ── Invoice document (2/3) ── */}
        <div className="lg:col-span-2">
          <div className="relative overflow-hidden rounded-lg border border-surface-border bg-white p-4 shadow-card sm:p-8">
            {/* Status ribbon */}
            <StatusRibbon status={status} staff={isStaff} twoFact={twoFact} />

            {/* Invoice letterhead */}
            <div className="mb-6 flex items-start justify-between gap-4">
              <div>
                <p className="font-display text-2xl text-navy">Invoice</p>
                <p className="mt-1 font-mono text-xs text-navy/70">
                  {invoice.invoiceNumber} ·{" "}
                  {fmtCalendarDate(invoice.issueDate ?? invoice.createdAt)}
                </p>
              </div>
              <div className="flex flex-col items-end gap-2">
                <TenantLogo
                  className="h-8 w-8"
                  showName
                  nameClassName="text-base font-semibold text-navy"
                />
                {balanceDue > 0 && (
                  <div className="text-right">
                    <p className="eyebrow-label">Balance due</p>
                    <p
                      className={cn(
                        "money text-2xl font-semibold",
                        status === "DRAFT" ? "text-navy" : "text-danger",
                      )}
                    >
                      {fmt(balanceDue)}
                    </p>
                  </div>
                )}
                {balanceDue === 0 && status === "PAID" && (
                  <p className="text-lg font-semibold text-success">Paid in Full</p>
                )}
              </div>
            </div>

            {/* Billing + dates */}
            <div className="mb-6 grid grid-cols-1 gap-6 border-t border-surface-border pt-4 sm:grid-cols-2">
              <div>
                <p className="eyebrow-label mb-1.5">Bill To</p>
                <p className="text-sm font-semibold text-navy">
                  {invoice.customer?.businessName ?? "—"}
                </p>
                {invoice.customer?.contactName && (
                  <p className="text-sm text-navy/70">{invoice.customer.contactName}</p>
                )}
                {invoice.customer?.address && (
                  <p className="mt-1 text-xs text-navy/70 whitespace-pre-line">
                    {invoice.customer.address}
                  </p>
                )}
              </div>
              <div className="text-right space-y-1">
                <p className="eyebrow-label mb-1.5">Invoice Details</p>
                <p className="text-sm text-navy/70">
                  <span className="font-medium text-navy">Issue Date:</span>{" "}
                  {fmtCalendarDate(invoice.issueDate ?? invoice.createdAt)}
                </p>
                {invoice.dueDate && showTerms && (
                  <p className="text-sm text-navy/70">
                    <span className="font-medium text-navy">Due Date:</span>{" "}
                    <span
                      data-testid="invoice-due-date"
                      className={cn(facts.late && "font-medium text-danger")}
                    >
                      {fmtCalendarDate(invoice.dueDate)}
                    </span>
                  </p>
                )}
                {/* Structured "Net 30"-style label — distinct from the long-form
                    Terms & Conditions text below, which keeps its own line. */}
                {invoice.paymentTermsLabel && showTerms && (
                  <p className="text-sm text-navy/70">
                    <span className="font-medium text-navy">Terms:</span>{" "}
                    {invoice.paymentTermsLabel}
                  </p>
                )}
                {invoice.depositOverdue && (
                  <p>
                    <span className="inline-flex items-center gap-1 rounded-full bg-danger/10 px-2 py-0.5 text-xs font-semibold text-danger">
                      Deposit overdue
                    </span>
                  </p>
                )}
                {termsAndConditions && (
                  <p className="text-sm text-navy/70">
                    <span className="font-medium text-navy">Terms &amp; Conditions:</span>{" "}
                    {termsAndConditions}
                  </p>
                )}
                {(invoice as any).orderNumber && (
                  <p className="text-sm text-navy/70">
                    <span className="font-medium text-navy">Reference:</span>{" "}
                    {(invoice as any).orderNumber}
                  </p>
                )}
              </div>
            </div>

            {/* Line items table — Ledger surface header */}
            <div className="-mx-4 overflow-x-auto sm:-mx-8">
              <table className="w-full text-sm">
                <thead className="border-y border-surface-border bg-surface-raised">
                  <tr>
                    <th className="eyebrow-label px-4 py-2.5 text-left sm:px-8">Item</th>
                    <th className="eyebrow-label px-2 py-2.5 text-right sm:px-4">Qty</th>
                    <th className="eyebrow-label px-2 py-2.5 text-right sm:px-4">Unit Price</th>
                    {showPerPiece && (
                      <th className="eyebrow-label px-2 py-2.5 text-right sm:px-4">Per piece</th>
                    )}
                    <th className="eyebrow-label px-4 py-2.5 text-right sm:px-8">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-surface-border">
                  {sectionedRows.rows.map((row, rowIndex) => {
                    if (row.kind === "heading") {
                      return (
                        <tr key={`section-${rowIndex}-${row.label}`} className="bg-amber-50/40">
                          <td
                            colSpan={showPerPiece ? 5 : 4}
                            className="px-4 py-2 text-[11px] font-semibold sm:px-8 uppercase tracking-wider text-amber-700"
                          >
                            {row.label}
                            {sectionedRows.grouped ? "" : " · regulated"}
                          </td>
                        </tr>
                      );
                    }
                    if (row.kind === "subtotal") {
                      return (
                        <tr
                          key={`subtotal-${rowIndex}-${row.label}`}
                          className="border-t border-surface-border"
                          data-testid="section-subtotal-row"
                        >
                          <td
                            colSpan={showPerPiece ? 4 : 3}
                            className="px-8 py-2 text-sm font-semibold text-navy"
                          >
                            {row.label} subtotal
                          </td>
                          <td className="px-8 py-2 text-right text-sm font-semibold tabular-nums text-navy">
                            {fmt(row.total)}
                          </td>
                        </tr>
                      );
                    }
                    const item = row.item;
                    // SA-827: pieces / components layouts come from pricing; "today" keeps the row below.
                    const display = invoiceItemDisplayLines(item);
                    const groupRow = (
                      <tr
                        key={item.id}
                        className="hover:bg-surface-raised"
                        data-testid={
                          display.layout === "components"
                            ? `display-group-row-${item.id}`
                            : display.layout === "pieces"
                              ? `display-pieces-${item.id}`
                              : undefined
                        }
                      >
                        <td className="px-4 py-3 font-medium text-navy sm:px-8">
                          {item.description}
                          {item.notes && (
                            <LineNote note={item.notes} className="text-xs text-navy/60" />
                          )}
                          {/* The component rows replace the "(included)" sub-lines in the components layout. */}
                          {display.layout !== "components" && (
                            <ComponentSubLines components={item.components} />
                          )}
                          <RestrictionOverrideNote line={item} />
                        </td>
                        <td className="px-2 py-3 text-right sm:px-4">
                          <span
                            className="mono text-navy/70"
                            title={
                              item.boxes != null || item.pieces != null
                                ? `${Number(item.qty)} pcs total`
                                : undefined
                            }
                          >
                            {display.layout === "pieces"
                              ? displayQtyText(display.qty, display.unitLabel)
                              : invoiceLineQtyText(item)}
                          </span>
                          {/* BUY_N_GET_M: name the free units, or the reduced
                              subtotal reads as a pricing error. */}
                          {Number(item.promoFreeUnits ?? 0) > 0 && (
                            <p className="mt-0.5 text-[10px] font-medium text-amber-700">
                              {Number(item.promoFreeUnits)} free
                            </p>
                          )}
                        </td>
                        <td className="px-2 py-3 text-right sm:px-4">
                          {/* Row 322c: the struck original follows pricing's showOriginalPrice (the PDF's rule). */}
                          {display.layout === "pieces" ? (
                            <InvoiceLinePrice
                              item={item}
                              hideOriginal={hideOriginal}
                              chargedText={basePriceText(display.unitPrice)}
                              noStrike
                            />
                          ) : (
                            <InvoiceLinePrice item={item} hideOriginal={hideOriginal} />
                          )}
                          {/* Suggested retail price, snapshotted at line creation — appears
                              regardless of priceType. Keyed off data presence, not the flag,
                              so an issued invoice keeps rendering it even if the tenant later
                              loses the MSRP addon. */}
                          {item.msrp != null && (
                            <p className="mt-0.5 text-[10px] text-navy/50">
                              MSRP {fmt(Number(item.msrp))}/{baseUnitSuffix(item.perBaseUnit)}
                            </p>
                          )}
                        </td>
                        {showPerPiece && (
                          <td className="mono px-2 py-3 text-right text-navy/70 sm:px-4">
                            {item.perBaseUnit && display.layout === "today"
                              ? formatPerBaseUnitPrice(item.perBaseUnit)
                              : null}
                          </td>
                        )}
                        <InvoiceLineAmount item={item} />
                      </tr>
                    );
                    if (display.layout === "components") {
                      return (
                        <InvoiceDisplayRows
                          key={item.id}
                          lines={display}
                          itemId={item.id}
                          fmt={fmt}
                          variant="staff"
                          perPieceCol={showPerPiece}
                        >
                          {groupRow}
                        </InvoiceDisplayRows>
                      );
                    }
                    return groupRow;
                  })}
                </tbody>
              </table>
            </div>

            {/* W-1367: Summary by category (null unless grouped and reconciled) */}
            <CategorySummary
              rows={invoiceCategorySummary(
                invoice.items ?? [],
                invoice.lineGrouping,
                invoice.subtotal,
              )}
            />

            {/* Totals footer */}
            <div className="mt-4 flex justify-end">
              <InvoiceTotalsSummary
                subtotal={Number(invoice.subtotal)}
                discount={discount}
                taxAmount={taxSplit.tax}
                chargeLines={taxSplit.charges}
                shippingFee={shippingFee}
                amountPaid={amountPaid}
                creditApplied={creditApplied}
                advanceApplied={advanceApplied}
                balanceDue={balanceDue}
                isDraft={status === "DRAFT"}
                itemCount={formatInvoiceLineCounts(invoice.items ?? [])}
                accountBlock={invoice.accountBlock}
                customerId={invoice.customerId}
              />
            </div>

            {/* Notes */}
            {invoice.notes && (
              <div className="mt-6 border-t border-surface-border pt-4">
                <p className="eyebrow-label mb-1.5">Notes</p>
                <p className="text-sm text-navy/70 whitespace-pre-line">{invoice.notes}</p>
              </div>
            )}
          </div>

          {/* Adjust prices Panel */}
          {showAdjustPanel && (
            <AdjustPricesPanel
              invoice={invoice}
              onClose={() => setShowAdjustPanel(false)}
              onCreditRefused={credit.caught}
            />
          )}
        </div>

        {/* ── Sidebar (1/3) ── */}
        <div className="space-y-4">
          {/* Linked order */}
          {(invoice as any).orderId && (
            <Card title="Linked Order">
              <div className="flex items-center gap-3">
                <Package className="h-4 w-4 text-navy/70" />
                <LinkedOrderLine
                  orderId={(invoice as any).orderId}
                  orderNumber={invoice.order?.orderNumber}
                  onPreview={() => setOrderPreviewOpen(true)}
                />
              </div>
            </Card>
          )}

          {/* Carrier shipment — operator records carrier + tracking number; editable
              on any non-void invoice (read-only once void / written off). Gated so it
              doesn't render on every invoice. The invoice payload's `order` selection
              (invoices.service.ts findOne) does NOT carry fulfillPath — widening it is
              out of scope for this package — so unlike the order detail page this can't
              gate on fulfillPath === "SHIP". Order-linked invoices instead show the card
              only once tracking exists: it's recorded on the ORDER, which mirrors carrier/
              tracking onto every non-void invoice of that order (orders.service
              updateShipment). A standalone invoice has no order to record it on, so it
              always keeps the card — this is its only place to enter tracking. */}
          {(!invoice.orderId || invoice.shippingCarrier || invoice.shippingTrackingNumber) && (
            <ShipmentCard
              carrier={invoice.shippingCarrier}
              trackingNumber={invoice.shippingTrackingNumber}
              shippedAt={invoice.shippedAt}
              orderStatus={invoice.order?.status}
              isSaving={updateShipment.isPending}
              readOnly={status === "VOID" || status === "WRITTEN_OFF" || !isStaff}
              onSave={(values) => updateShipment.mutateAsync({ id: invoice.id, ...values })}
            />
          )}

          <span id="payment-history" className="block scroll-mt-24" />
          <Card title="Payment History">
            {payments.length === 0 ? (
              <div className="flex flex-col items-center gap-2 py-6 text-center">
                <div className="flex h-11 w-11 items-center justify-center rounded-lg bg-surface-raised">
                  <CreditCard className="h-5 w-5 text-navy/30" />
                </div>
                <p className="font-display text-base text-navy">No payments yet</p>
                {isStaff && (
                  <p className="max-w-[240px] text-xs text-navy/70">
                    Record a payment to apply it against this balance.
                  </p>
                )}
              </div>
            ) : (
              <ul className="-mx-6 -mb-6 divide-y divide-surface-border">
                {payments.map((pmt) => {
                  const isVoided = pmt.status === "VOID";
                  const isEditable =
                    pmt.method !== "CREDIT_NOTE" &&
                    pmt.method !== "ADVANCE" &&
                    !isVoided &&
                    status !== "VOID" &&
                    status !== "WRITTEN_OFF" &&
                    status !== "PAID";
                  const checkStatusForRow = effectiveCheckStatus(pmt);
                  // P5-12: available on any CHECK payment that isn't voided yet — a
                  // paid invoice can still have its check advanced/bounced.
                  const canSetCheckStatus = pmt.method === "CHECK" && !isVoided;
                  // W-1503 H-3w: a voided cash/check/card row can be taken again, pre-filled. R-1311: only where
                  // Record payment is offered (an open invoice); disabled while read-only, like Record payment.
                  const canRecordAgain =
                    isStaff &&
                    isVoided &&
                    canRecordPayment &&
                    pmt.method !== "CREDIT_NOTE" &&
                    pmt.method !== "ADVANCE";
                  return (
                    <li key={pmt.id} className="group flex items-start gap-3 px-6 py-4">
                      <div
                        className={cn(
                          "mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full",
                          isVoided ? "bg-navy/5" : "bg-success-bg",
                        )}
                      >
                        {isVoided ? (
                          <XCircle className="h-4 w-4 text-navy/30" />
                        ) : (
                          <CheckCircle2 className="h-4 w-4 text-success" />
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <span
                            className={cn(
                              "money text-sm font-semibold",
                              isVoided ? "text-navy/40 line-through" : "text-navy",
                            )}
                          >
                            {fmt(Number(pmt.amount))}
                          </span>
                          <div className="flex items-center gap-1">
                            <span className="text-xs text-navy/70">
                              {fmtDate(pmt.paidAt ?? pmt.createdAt)}
                              {pmt.settledAt && (
                                <span className="text-navy/40">
                                  {" "}
                                  · landed {fmtDate(pmt.settledAt)}
                                </span>
                              )}
                            </span>
                            {isStaff && pmt.noLongerFits && !isVoided && !isEditable && (
                              <button
                                onClick={() => handleVoidPayment(pmt)}
                                className={cn(
                                  TAP_TARGET,
                                  "rounded p-1 text-navy/30 transition-all hover:text-danger",
                                )}
                                title="Void payment"
                              >
                                <XCircle className="h-3.5 w-3.5" />
                              </button>
                            )}
                            {isStaff && isEditable && (
                              <>
                                <button
                                  onClick={() => setEditingPayment(pmt)}
                                  className={cn(
                                    TAP_TARGET,
                                    "touch-reveal rounded p-1 text-navy/30 opacity-0 transition-all group-hover:opacity-100 hover:text-brand-500",
                                  )}
                                  title="Edit payment"
                                >
                                  <Pencil className="h-3.5 w-3.5" />
                                </button>
                                <button
                                  onClick={() => setDeletingPayment(pmt)}
                                  className={cn(
                                    TAP_TARGET,
                                    "touch-reveal rounded p-1 text-navy/30 opacity-0 transition-all group-hover:opacity-100 hover:text-danger",
                                  )}
                                  title="Void payment"
                                >
                                  <XCircle className="h-3.5 w-3.5" />
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-2">
                          <span
                            className={cn(
                              "inline-flex items-center rounded-full px-2 py-0.5 text-xs font-semibold",
                              methodBadgeClass(pmt.method),
                            )}
                          >
                            {methodLabel(pmt.method)}
                          </span>
                          {pmt.status === "DRAFT" && <DraftPaymentBadge />}
                          {checkStatusForRow && <CheckStatusBadge status={checkStatusForRow} />}
                          {pmt.reference && (
                            <span className="text-xs text-navy/70">· {pmt.reference}</span>
                          )}
                          {pmt.method !== "CREDIT_NOTE" && pmt.method !== "ADVANCE" && (
                            <Link
                              href={`/finance/payments/${pmt.id}`}
                              className="text-xs font-medium text-brand-600 hover:underline"
                            >
                              View receipt
                            </Link>
                          )}
                        </div>
                        {pmt.noLongerFits && !isVoided && (
                          <p className="mt-1 text-xs font-medium text-warning">
                            {PAYMENT_NO_LONGER_FITS_COPY}
                          </p>
                        )}
                        {isVoided && (
                          <VoidedPaymentLine
                            payment={pmt}
                            canRecordAgain={canRecordAgain}
                            balanceDue={balanceDue}
                            onRecordAgain={(amount) => {
                              setPaymentPrefill({
                                method: pmt.method as SelectablePaymentMethod,
                                amount,
                                reference: pmt.reference ?? "",
                                notes: pmt.notes ?? "",
                              });
                              setIsPaymentOpen(true);
                            }}
                          />
                        )}
                        {pmt.notes && <p className="mt-0.5 text-xs text-navy/70">{pmt.notes}</p>}
                        {pmt.imageKey && (
                          <button
                            type="button"
                            onClick={() => handleViewPaymentImage(pmt.id)}
                            className="mt-1 flex items-center gap-1 text-xs font-medium text-brand-600 hover:underline"
                          >
                            <Paperclip className="h-3 w-3" />
                            View image
                          </button>
                        )}
                        {pmt.method === "CREDIT_NOTE" &&
                          (() => {
                            const cnInfo = creditNoteOf(pmt);
                            if (!cnInfo) return null;
                            return (
                              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-navy/70">
                                <Link
                                  href={`/credit-notes/${cnInfo.id}`}
                                  className="font-mono text-brand-600 hover:underline"
                                >
                                  {cnInfo.creditNoteNumber}
                                </Link>
                                {cnInfo.reason && <span>— {cnInfo.reason}</span>}
                                <RemoveCreditButton
                                  role={user?.role}
                                  voided={isVoided}
                                  onRemove={() => setRemovingCreditPayment(pmt)}
                                />
                              </div>
                            );
                          })()}
                        {isStaff && canSetCheckStatus && (
                          <div className="mt-1.5">
                            <DropdownMenu
                              trigger={
                                <button className="flex items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium text-navy/70 transition-colors hover:bg-surface-raised hover:text-navy">
                                  Check
                                  <ChevronDown className="h-3 w-3" />
                                </button>
                              }
                              items={[
                                {
                                  label: "Mark deposited",
                                  onClick: () => handleSetCheckStatus(pmt.id, "DEPOSITED"),
                                  disabled:
                                    readOnlyGate.readOnly ||
                                    !CHECK_TRANSITIONS[checkStatusForRow ?? "RECORDED"].includes(
                                      "DEPOSITED",
                                    ),
                                },
                                {
                                  label: "Mark cleared",
                                  onClick: () => handleSetCheckStatus(pmt.id, "CLEARED"),
                                  disabled:
                                    readOnlyGate.readOnly ||
                                    !CHECK_TRANSITIONS[checkStatusForRow ?? "RECORDED"].includes(
                                      "CLEARED",
                                    ),
                                },
                                {
                                  label: "Mark bounced…",
                                  onClick: () => setBouncingPayment(pmt),
                                  danger: true,
                                  disabled:
                                    readOnlyGate.readOnly ||
                                    !CHECK_TRANSITIONS[checkStatusForRow ?? "RECORDED"].includes(
                                      "BOUNCED",
                                    ),
                                },
                              ]}
                            />
                          </div>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
            {isStaff && canRecordPayment && (
              <div className="mt-4">
                <WriteButton
                  variant="secondary"
                  size="sm"
                  className="w-full"
                  leftIcon={<CreditCard className="h-4 w-4" />}
                  onClick={() => setIsPaymentOpen(true)}
                >
                  Record payment
                </WriteButton>
                <ReadOnlyHint />
              </div>
            )}
          </Card>

          {/* Balance summary */}
          <Card>
            <dl className="space-y-2 text-sm">
              <div className="flex items-center justify-between">
                <dt className="text-navy/70">Invoice total</dt>
                <dd className="money font-medium text-navy">{fmt(total)}</dd>
              </div>
              <div className="flex items-center justify-between">
                <dt className="text-navy/70">Payments received</dt>
                <dd className="money font-medium text-success">{fmt(amountPaid)}</dd>
              </div>
              {/* B421: neutral styling — never text-success — a credit note or
                  advance reduces the balance but isn't cash received. */}
              {creditApplied > 0 && (
                <div className="flex items-center justify-between">
                  <dt className="text-navy/70">Credits applied</dt>
                  <dd className="money font-medium text-navy">{fmt(creditApplied)}</dd>
                </div>
              )}
              {advanceApplied > 0 && (
                <div className="flex items-center justify-between">
                  <dt className="text-navy/70">Advance applied</dt>
                  <dd className="money font-medium text-navy">{fmt(advanceApplied)}</dd>
                </div>
              )}
              <div
                className={cn(
                  "flex items-center justify-between border-t border-surface-border pt-2 font-semibold",
                  status === "DRAFT"
                    ? "text-navy"
                    : balanceDue > 0
                      ? "text-danger"
                      : "text-success",
                )}
              >
                <dt>Balance due</dt>
                <dd className="money">{fmt(balanceDue)}</dd>
              </div>
            </dl>
          </Card>
          {isStaff && <AuditHistoryPanel entityType="invoice" entityId={invoice.id} />}
        </div>
      </div>

      {/* Modals */}
      <RecordPaymentModal
        isOpen={isPaymentOpen}
        onClose={() => setIsPaymentOpen(false)}
        onRecord={handleRecordPayment}
        balanceDue={balanceDue}
        isPending={recordPayment.isPending}
        statusCheck={paymentStatus}
        prefill={paymentPrefill}
      />

      {isAdvanceOpen && invoice.customerId && (
        <ApplyAdvanceModal
          isOpen={isAdvanceOpen}
          onClose={() => setIsAdvanceOpen(false)}
          customerId={invoice.customerId}
          invoiceId={invoice.id}
          invoiceNumber={invoice.invoiceNumber}
        />
      )}

      <EditPaymentModal
        isOpen={!!editingPayment}
        onClose={() => setEditingPayment(null)}
        onSave={handleSavePayment}
        payment={editingPayment}
        maxAmount={editPaymentMax}
        isPending={updatePayment.isPending}
      />

      <VoidPaymentModal
        isOpen={!!deletingPayment}
        onClose={() => setDeletingPayment(null)}
        onConfirm={handleDeletePayment}
        amount={Number(deletingPayment?.amount ?? 0)}
        isPending={deletePayment.isPending}
      />

      <MarkBouncedModal
        isOpen={!!bouncingPayment}
        onClose={() => setBouncingPayment(null)}
        onConfirm={(nsfFeeAmount) => {
          if (!bouncingPayment) return;
          handleSetCheckStatus(bouncingPayment.id, "BOUNCED", nsfFeeAmount);
        }}
        amount={Number(bouncingPayment?.amount ?? 0)}
        isPending={setCheckStatus.isPending}
      />

      <ConfirmDialog
        open={!!removingCreditPayment}
        onClose={() => setRemovingCreditPayment(null)}
        onConfirm={handleRemoveCredit}
        title="Remove this credit?"
        description={`This will un-apply ${fmt(Number(removingCreditPayment?.amount ?? 0))} from this invoice and restore it to the credit note's balance.`}
        confirmLabel="Remove credit"
        loading={unapplyCreditNote.isPending}
      />

      <VoidConfirmModal
        isOpen={isVoidOpen}
        onClose={() => setIsVoidOpen(false)}
        onConfirm={handleVoid}
        invoiceNumber={invoice.invoiceNumber}
        isPending={voidInvoice.isPending}
      />

      <Modal
        open={isReopenOpen}
        onClose={() => setIsReopenOpen(false)}
        title="Reopen invoice?"
        description={`Invoice ${invoice.invoiceNumber} will be moved back to the appropriate open state.`}
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => setIsReopenOpen(false)}
              disabled={reopenInvoice.isPending}
            >
              Cancel
            </Button>
            <Button variant="primary" onClick={handleReopen} loading={reopenInvoice.isPending}>
              <RotateCcw className="mr-1.5 h-4 w-4" />
              Reopen invoice
            </Button>
          </>
        }
      >
        <p className="text-sm text-navy/70">
          Are you sure you want to reopen this invoice? This will change its status back to the
          appropriate state.
        </p>
      </Modal>

      <WriteOffModal
        isOpen={isWriteOffOpen}
        onClose={() => setIsWriteOffOpen(false)}
        onConfirm={handleWriteOff}
        invoiceNumber={invoice.invoiceNumber}
        amount={fmt(balanceDue)}
        isPending={writeOffInvoice.isPending}
      />

      <EditTermsModal
        isOpen={isEditTermsOpen}
        onClose={() => setIsEditTermsOpen(false)}
        onConfirm={handleUpdateTerms}
        invoice={invoice}
        isPending={updateTerms.isPending}
        // W-1487 item 22: after issue only a tenant admin changes the terms (the API's isAdminInTenant).
        canChangeTerms={status === "DRAFT" || user?.role === "TENANT_ADMIN"}
      />

      <Modal
        open={isRevertToDraftOpen}
        onClose={() => setIsRevertToDraftOpen(false)}
        title="Revert to draft?"
        description={`Invoice ${invoice.invoiceNumber} will be moved back to Draft status.`}
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => setIsRevertToDraftOpen(false)}
              disabled={revertToDraft.isPending}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                revertToDraft.mutate(invoice.id, {
                  onSuccess: () => {
                    setIsRevertToDraftOpen(false);
                    toast({ title: "Invoice reverted to draft", variant: "success" });
                  },
                  onError: (e: any) =>
                    toast({
                      title: "Failed to revert the invoice to draft",
                      description: e?.response?.data?.message ?? "Please try again.",
                      variant: "error",
                    }),
                });
              }}
              loading={revertToDraft.isPending}
            >
              <RotateCcw className="mr-1.5 h-4 w-4" />
              Revert to draft
            </Button>
          </>
        }
      >
        <p className="text-sm text-navy/70">
          This returns the invoice to a draft. No payments have been recorded, so this is safe to
          revert.
        </p>
      </Modal>

      <Modal
        open={isUnvoidOpen}
        onClose={() => setIsUnvoidOpen(false)}
        title="Unvoid invoice?"
        description={`Invoice ${invoice.invoiceNumber} will be moved back to Draft status.`}
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => setIsUnvoidOpen(false)}
              disabled={unvoid.isPending}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                const run = () =>
                  unvoid.mutate(rw.attach(invoice.id), {
                    onSuccess: (res: UnvoidInvoiceResult | undefined) => {
                      setIsUnvoidOpen(false);
                      // SA-839 §3: one more line when the void sat in an already-filed month.
                      const note = unvoidAmendedPeriodNote(res?.amendedPeriod);
                      toast({
                        title: "Invoice unvoided — now a draft",
                        variant: "success",
                        ...(note ? { description: note } : {}),
                      });
                    },
                    onError: (e: any) => {
                      if (rw.handle(e, run)) {
                        setIsUnvoidOpen(false); // the warning dialog owns the screen; "Sell anyway" re-runs this
                        return;
                      }
                      toast({
                        title: "Failed to unvoid the invoice",
                        description:
                          unvoidRefusalCopy(e) ?? e?.response?.data?.message ?? "Please try again.",
                        variant: "error",
                      });
                    },
                  });
                run();
              }}
              loading={unvoid.isPending}
            >
              <RotateCcw className="mr-1.5 h-4 w-4" />
              Unvoid
            </Button>
          </>
        }
      >
        <p className="text-sm text-navy/70">
          Are you sure you want to unvoid this invoice? It will return to Draft status and can be
          edited and re-sent.
        </p>
      </Modal>

      {credit.dialog}
      <NoEmailModal
        reason={sendBlocked}
        onClose={() => setSendBlocked(null)}
        customerName={invoice.customer?.businessName ?? "This customer"}
        onMarkSent={handleMarkAsSent}
        onDownload={() => {
          handleDownloadPdf();
          setSendBlocked(null);
        }}
        onPrint={() => {
          handlePrint();
          setSendBlocked(null);
        }}
        isPending={sendInvoice.isPending}
      />

      {(invoice as any).orderId && (
        <OrderPreviewModal
          open={orderPreviewOpen}
          onClose={() => setOrderPreviewOpen(false)}
          orderId={(invoice as any).orderId}
        />
      )}
      {duplicateDialog}
      {rw.dialog}
    </div>
  );
}
