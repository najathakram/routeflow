"use client";

import { orderLineName } from "@/lib/product-display";
import * as React from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import {
  CheckCircle2,
  XCircle,
  Truck,
  PackageCheck,
  RefreshCw,
  SkipForward,
  Loader2,
  Clock,
  Ban,
} from "lucide-react";
import { Button, Card, Modal, Select, cn, useToast, Badge } from "@routeflow/ui/web";
import { usePageTitle } from "@/lib/page-title-context";
import { useAuth } from "@/lib/auth-context";
import { seesStaffControls } from "@/lib/default-unit-line";
import type { InlineRefundTender } from "@routeflow/types";
import { undoAmendedPeriodNote } from "@routeflow/types";
import { cashAndCredit, refundSuccessToast } from "@/lib/refund-toast";
import { noCashLine, TENDER_OPTIONS } from "../_components/refund-copy";
import { RefundSlipAction } from "../_components/RefundSlipAction";
import { HeldReturnActions } from "../_components/HeldReturnActions";
import {
  REFUSED_COPY,
  UNDO_ACCESS_COPY,
  UndoReturnSheet,
  useUndoReturnAccess,
} from "../_components/UndoReturnSheet";
import { RETURN_MIXED_UNIT_PRODUCT_COPY, refundErrorMessage } from "@/lib/credit-note-error-copy";
import { REASON_LABELS } from "@/lib/return-labels";
import { orderedItemQtyText, returnedItemQtyText } from "@/lib/return-line-qty";
import {
  useReturn,
  useApproveReturn,
  useRejectReturn,
  useMarkReturnInTransit,
  useMarkReturnReceived,
  useProcessRefund,
  useCancelReturn,
  type Return,
  type ReturnStatus,
  type RefundMethod,
  type ProcessRefundDto,
} from "@/lib/api/returns";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function fmtDate(d: string) {
  return new Date(d).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function fmtDateTime(d: string) {
  return new Date(d).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

// ─── Status timeline labels ────────────────────────────────────────────────────

const STATUS_LABELS: Record<ReturnStatus, string> = {
  PENDING: "Pending",
  APPROVED: "Approved",
  IN_TRANSIT: "In Transit",
  RECEIVED: "Received",
  REFUNDED: "Refunded",
  REJECTED: "Rejected",
  CANCELLED: "Cancelled",
  PROCESSED: "Processed",
};

// ─── Reason label ─────────────────────────────────────────────────────────────

const REFUND_METHOD_LABELS: Record<RefundMethod, string> = {
  CREDIT_NOTE: "Store credit (credit memo)",
  EXTERNAL_REFUND: "Refunded (cash / card / check)",
};

function fmtMoney(n: number | null | undefined): string {
  return n == null ? "—" : `$${Number(n).toFixed(2)}`;
}

// `refundEstimateReason` is a machine token on the wire (the api keeps it that way so the
// field stays parseable); the copy layer lives here. Unknown tokens fall back to a generic
// line rather than leaking SCREAMING_SNAKE at the operator.
const REFUND_ESTIMATE_REASON_LABELS: Record<string, string> = {
  NOTHING_CREDITABLE: "Nothing billed on this order can be refunded.",
  NOTHING_BILLED:
    "None of the returned items were billed on this order, so there is nothing to refund.",
  // B976 (SA-1042): a product sold in different units has no single price; the same words the refund toast uses (one source).
  UNIT_UNRESOLVED: RETURN_MIXED_UNIT_PRODUCT_COPY,
};

function refundEstimateReasonText(reason: string): string {
  return REFUND_ESTIMATE_REASON_LABELS[reason] ?? "No refundable amount";
}

// ─── Resolve Return Modal ─────────────────────────────────────────────────────

type Shown = Pick<ProcessRefundDto, "amountShown" | "cashShown">;

function ResolveReturnModal({
  isOpen,
  onClose,
  onConfirm,
  isPending,
  refundEstimate,
  refundable,
  cashLeft = 0,
  refundEstimateReason,
  tenderRequired = false,
  walkIn = false,
}: {
  isOpen: boolean;
  /** W-913: a walk-in return is refunded at the till; store credit is not offered (the server refuses it). */
  walkIn?: boolean;
  /** SA-740r2: a COUNTER order's recorded refund must say how it was paid (the cash cap treats none as cash). */
  tenderRequired?: boolean;
  onClose: () => void;
  onConfirm: (method: RefundMethod, tender: InlineRefundTender | undefined, shown: Shown) => void;
  isPending: boolean;
  refundEstimate?: number | null;
  /** W-3198: what the return gives back now, and the cash the sale has left; absent from an older server. */
  refundable?: number;
  cashLeft?: number;
  refundEstimateReason?: string | null;
}) {
  const defaultMethod: RefundMethod = walkIn ? "EXTERNAL_REFUND" : "CREDIT_NOTE";
  const [method, setMethod] = React.useState<RefundMethod>(defaultMethod);
  // SA-740r2: optional ("" = not recorded). Only meaningful for the refund option; reset whenever the modal opens.
  const [tender, setTender] = React.useState<InlineRefundTender | "">("");
  // W-3198: with less cash left than the refund, Cash gives that and the rest as store credit; a walk-in can't have credit
  const cashShort = refundable != null && refundable > cashLeft + 0.001;
  const noCash = cashShort && (cashLeft <= 0 || walkIn);
  const worksInstead = noCash && walkIn && cashLeft > 0 ? "CARD" : "";

  React.useEffect(() => {
    if (isOpen) {
      setMethod(defaultMethod);
      setTender(worksInstead);
    }
  }, [isOpen, defaultMethod, noCash, worksInstead]);

  const amount = refundable ?? refundEstimate;
  const lessCash = cashShort && method === "EXTERNAL_REFUND" && tender === "CASH";
  const amountLabel = fmtMoney(amount);
  const paidBy = method === "EXTERNAL_REFUND" && tender ? tender : undefined;
  // The server reports 0 WITH a reason when the basis is not creditable (nothing
  // billed / no headroom left). Showing it here is the difference between a genuine
  // $0 and a store-credit attempt that can only ever be refused.
  const estimateReasonLabel =
    refundEstimateReason && !amount ? refundEstimateReasonText(refundEstimateReason) : null;

  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Resolve Return"
      description={`Choose how the ${amountLabel} for this return is settled with the customer.`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          <Button
            onClick={() =>
              onConfirm(method, paidBy, {
                amountShown: Number(amount),
                cashShown: lessCash ? cashLeft : undefined,
              })
            }
            loading={isPending}
            disabled={method === "EXTERNAL_REFUND" && tenderRequired && !tender}
          >
            Resolve Return
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {estimateReasonLabel && <p className="text-xs text-navy/70">{estimateReasonLabel}</p>}
        {noCash && method === "EXTERNAL_REFUND" && (
          <p className="text-sm text-navy" role="status">
            {noCashLine(cashLeft, amountLabel)}
          </p>
        )}
        {!walkIn && (
          <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-surface-border p-3 hover:bg-surface-raised">
            <input
              type="radio"
              name="resolve-method"
              checked={method === "CREDIT_NOTE"}
              onChange={() => setMethod("CREDIT_NOTE")}
              className="mt-0.5 accent-brand-500"
            />
            <span>
              <span className="block text-sm font-medium text-navy">
                Issue store credit (credit memo)
              </span>
              <span className="block text-xs text-navy/70">
                Mints a {fmtMoney(amount)} credit memo for the customer, linked to this return.
              </span>
            </span>
          </label>
        )}
        <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-surface-border p-3 hover:bg-surface-raised">
          <input
            type="radio"
            name="resolve-method"
            checked={method === "EXTERNAL_REFUND"}
            onChange={() => setMethod("EXTERNAL_REFUND")}
            className="mt-0.5 accent-brand-500"
          />
          <span>
            <span className="block text-sm font-medium text-navy">
              Refund (cash / card / check)
            </span>
            <span className="block text-xs text-navy/70">
              {lessCash
                ? cashAndCredit(cashLeft, Number(amount))
                : `Records that ${amountLabel} was returned to the customer. Nothing is minted.`}
            </span>
          </span>
        </label>
        {method === "EXTERNAL_REFUND" && (
          <Select
            label="Refund by"
            value={tender}
            onChange={(e) => setTender(e.target.value as InlineRefundTender | "")}
            options={[
              ...(tenderRequired
                ? [{ value: "", label: "Choose…" }]
                : [{ value: "", label: "Not recorded" }]),
              ...TENDER_OPTIONS.filter((o) => !(noCash && o.value === "CASH")),
            ]}
          />
        )}
      </div>
    </Modal>
  );
}

// ─── Confirm Action Modal ─────────────────────────────────────────────────────

function ConfirmActionModal({
  isOpen,
  onClose,
  onConfirm,
  title,
  description,
  confirmLabel,
  closeLabel = "Cancel",
  variant,
  isPending,
}: {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  description: string;
  confirmLabel: string;
  closeLabel?: string;
  variant?: "danger" | "primary";
  isPending: boolean;
}) {
  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title={title}
      description={description}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            {closeLabel}
          </Button>
          <Button variant={variant ?? "primary"} onClick={onConfirm} loading={isPending}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <p className="text-sm text-navy/70">{description}</p>
    </Modal>
  );
}

// ─── Status timeline ──────────────────────────────────────────────────────────

const STATUS_ORDER: ReturnStatus[] = ["PENDING", "APPROVED", "IN_TRANSIT", "RECEIVED", "REFUNDED"];

// Where each status sits on the timeline: an index into STATUS_ORDER, or "closed" (the banner, no steps).
// PROCESSED is the same terminal step as REFUNDED (a return settled without a refund). Every status has an
// entry, so a new server status is a compile error here, not a timeline of pending steps (SA-1049 R2).
const TIMELINE_STEP: Record<ReturnStatus, number | "closed"> = {
  PENDING: 0,
  APPROVED: 1,
  IN_TRANSIT: 2,
  RECEIVED: 3,
  REFUNDED: 4,
  PROCESSED: 4,
  REJECTED: "closed",
  CANCELLED: "closed",
};

function StatusTimeline({
  currentStatus,
  logs,
}: {
  currentStatus: ReturnStatus;
  logs?: Return["logs"];
}) {
  const currentIdx = TIMELINE_STEP[currentStatus];
  if (currentIdx === "closed") {
    return (
      <div className="flex items-center gap-3 rounded-lg bg-red-50 px-4 py-3">
        <XCircle className="h-5 w-5 shrink-0 text-red-500" />
        <div>
          <p className="text-sm font-semibold text-red-700">
            {currentStatus === "CANCELLED" ? "Return Cancelled" : "Return Rejected"}
          </p>
          {logs && logs.length > 0 && (
            <p className="text-xs text-red-500">{fmtDateTime(logs[logs.length - 1].createdAt)}</p>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {STATUS_ORDER.map((step, idx) => {
        // the terminal step reads "Processed" (with its own log date) when that is how the return ended
        const s = idx === currentIdx ? currentStatus : step;
        const done = idx < currentIdx;
        const active = idx === currentIdx;
        const pending = idx > currentIdx;

        const log = logs?.find((l) => l.status === s);

        return (
          <div key={s} className="flex items-start gap-3">
            <div className="flex flex-col items-center">
              <div
                className={cn(
                  "flex h-7 w-7 shrink-0 items-center justify-center rounded-full",
                  done
                    ? "bg-green-100 text-green-600"
                    : active
                      ? "bg-brand-500 text-white"
                      : "bg-surface-raised text-navy/30",
                )}
              >
                {done ? (
                  <CheckCircle2 className="h-4 w-4" />
                ) : active ? (
                  <Clock className="h-3.5 w-3.5" />
                ) : (
                  <div className="h-2 w-2 rounded-full bg-navy/20" />
                )}
              </div>
              {idx < STATUS_ORDER.length - 1 && (
                <div
                  className={cn(
                    "mt-1 w-px flex-1 min-h-[16px]",
                    done ? "bg-green-200" : "bg-surface-border",
                  )}
                />
              )}
            </div>
            <div className="pb-3 pt-0.5">
              <p
                className={cn(
                  "text-sm font-medium",
                  done ? "text-navy" : active ? "text-brand-600" : "text-navy/70",
                )}
              >
                {STATUS_LABELS[s]}
              </p>
              {log && <p className="text-xs text-navy/70">{fmtDateTime(log.createdAt)}</p>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function ReturnDetailPage() {
  const params = useParams();
  const id = params.id as string;
  const { setTitle } = usePageTitle();
  const { toast } = useToast();
  const { user } = useAuth();

  const { data: ret, isLoading, isError } = useReturn(id);
  const approveReturn = useApproveReturn();
  const rejectReturn = useRejectReturn();
  const markInTransit = useMarkReturnInTransit();
  const markReceived = useMarkReturnReceived();
  const processRefund = useProcessRefund();
  const cancelReturn = useCancelReturn();

  const [isRefundOpen, setIsRefundOpen] = React.useState(false);
  const [isApproveOpen, setIsApproveOpen] = React.useState(false);
  const [isRejectOpen, setIsRejectOpen] = React.useState(false);
  const [isCancelOpen, setIsCancelOpen] = React.useState(false);
  // B1660 PR-1: "Undo this return" for an INLINE return, through the existing inline cancel.
  const [isUndoOpen, setIsUndoOpen] = React.useState(false);
  // The hook sits above the loading early return, so `ret` may still be undefined here; the body reads undoAccess only once it loads.
  const undoAccess = useUndoReturnAccess(ret?.kind === "STANDARD" ? "STANDARD" : "INLINE");

  React.useEffect(() => {
    setTitle(ret?.returnNumber ?? "Return", { pageHasH1: !isLoading });
  }, [ret, isLoading, setTitle]);

  if (isLoading) {
    return (
      <div className="flex items-center justify-center p-12">
        <Loader2 className="h-8 w-8 animate-spin text-navy/70" />
      </div>
    );
  }

  if (isError || !ret) {
    return (
      <div className="flex flex-col items-center gap-4 p-12 text-center">
        <h1 className="text-base font-medium text-navy">Return not found.</h1>
        <Button variant="secondary" href="/returns">
          Back to Returns
        </Button>
      </div>
    );
  }

  const status = ret.status;
  // #2406: an INLINE return (captured inside an order write) takes none of the standard-path
  // actions — the server refuses them all (INLINE_RETURN_USE_INLINE_ENDPOINTS).
  const isInline = ret.kind === "INLINE";
  // REG-B1: approve, reject, in transit, receive and resolve are staff-only in the API; one guard for the whole group.
  // A customer keeps Cancel (the API lets the owner of a return cancel it).
  const staffActions = !isInline && seesStaffControls(user?.role);
  // B1660: an INLINE return the cancel can still take back: credited (a cash/card/check payout cannot be), or received
  // held or awaiting its refund. A $0.00 capture (RECEIVED, no hold, no memo, no refund) was never billed: nothing to undo.
  // PR-2b: a STANDARD return can be undone once it is refunded to credit (the server decides the rest, by code).
  const canUndoInline = isInline
    ? (status === "REFUNDED" && !(ret.refundMethod === "EXTERNAL_REFUND" && ret.refundedAt)) ||
      (status === "RECEIVED" && !!(ret.holdReason || ret.creditNoteId || ret.refundMethod))
    : status === "REFUNDED" && ret.refundMethod === "CREDIT_NOTE";
  // B1660 C-10: an INLINE return paid back in cash, card or check stays final; the page says why, in the sheet's own words.
  const paidOutInCash =
    !!ret.cashPaid ||
    (ret.refundMethod === "EXTERNAL_REFUND" && !!ret.refundedAt && status === "REFUNDED");
  const canCancel =
    !isInline &&
    (["PENDING", "APPROVED", "IN_TRANSIT", "RECEIVED"] as ReturnStatus[]).includes(status);
  // W-3447: on a received return the customer's press only asks the office; nothing is cancelled.
  const asksOffice = status === "RECEIVED" && user?.role === "CUSTOMER";

  // ── Action handlers ──────────────────────────────────────────────────────────

  const handleApprove = () => {
    setIsApproveOpen(false);
    approveReturn.mutate(ret.id, {
      onSuccess: () => {
        toast({ title: "Return approved", variant: "success" });
      },
      onError: () => {
        toast({
          title: "Failed to approve return",
          description: "Please try again.",
          variant: "error",
        });
      },
    });
  };

  const handleReject = () => {
    rejectReturn.mutate(ret.id, {
      onSuccess: () => {
        setIsRejectOpen(false);
        toast({ title: "Return rejected", variant: "info" });
      },
      onError: () => {
        toast({
          title: "Failed to reject return",
          description: "Please try again.",
          variant: "error",
        });
      },
    });
  };

  const handleMarkInTransit = () => {
    markInTransit.mutate(ret.id, {
      onSuccess: () => {
        toast({ title: "Return marked in transit", variant: "success" });
      },
      onError: () => {
        toast({
          title: "Failed to update status",
          description: "Please try again.",
          variant: "error",
        });
      },
    });
  };

  const handleMarkReceived = () => {
    markReceived.mutate(
      { id: ret.id },
      {
        onSuccess: () => {
          toast({
            title: "Return received",
            description: "Items have been checked in.",
            variant: "success",
          });
        },
        onError: () => {
          toast({
            title: "Failed to update status",
            description: "Please try again.",
            variant: "error",
          });
        },
      },
    );
  };

  // "Resolve without receiving": receive with restock suppressed, then fall straight
  // into the same resolve modal. If the operator abandons that second step the return
  // simply sits at RECEIVED, which is truthful — nothing was minted or restocked.
  const handleResolveWithoutReceiving = () => {
    markReceived.mutate(
      { id: ret.id, restock: false },
      {
        onSuccess: () => {
          setIsRefundOpen(true);
        },
        onError: () => {
          toast({
            title: "Failed to update status",
            description: "Please try again.",
            variant: "error",
          });
        },
      },
    );
  };

  const handleCancel = () => {
    cancelReturn.mutate(ret.id, {
      onSuccess: (res) => {
        setIsCancelOpen(false);
        if (res?.status !== "CANCELLED") {
          toast({
            title:
              "Your return wasn't cancelled, because the office has already received the goods.",
            description: "The office can see that you asked.",
            variant: "info",
          });
          return;
        }
        // SA-839 §3: one more line when the return's reversal sat in an already-filed month.
        const note = undoAmendedPeriodNote(res?.amendedPeriod, "return");
        toast({
          title: "Return cancelled",
          variant: "info",
          ...(note ? { description: note } : {}),
        });
      },
      onError: () => {
        toast({
          title: "Failed to cancel return",
          description: "Please try again.",
          variant: "error",
        });
      },
    });
  };

  const handleResolveReturn = (
    method: RefundMethod,
    tender: InlineRefundTender | undefined,
    shown: Shown,
  ) => {
    processRefund.mutate(
      // SA-740r2: a tender rides only with a recorded refund, and only when the clerk chose one
      {
        id: ret.id,
        method,
        ...(method === "EXTERNAL_REFUND" && tender ? { tender } : {}),
        // an older server knows neither figure, and refuses the field
        ...(method === "EXTERNAL_REFUND" && ret.refundable != null ? shown : {}),
      },
      {
        onSuccess: (res) => {
          setIsRefundOpen(false);
          toast({ ...refundSuccessToast(method, res), variant: "success" });
        },
        // The refund path can refuse permanently (nothing billed is refundable, no headroom left on the order's
        // invoices, or a named invoice is out of room); retrying never clears those, so each such code has fixed copy.
        onError: (err: unknown) => {
          toast({
            title: "Failed to resolve return",
            // a code we have copy for gets it; anything else gets fixed words, never the server's text
            description:
              refundErrorMessage(err) ?? "Couldn't resolve this return. Nothing was changed.",
            variant: "error",
          });
        },
      },
    );
  };

  return (
    <div className="space-y-5 p-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-center gap-3">
          <h1 className="text-2xl font-bold text-navy">{ret.returnNumber}</h1>
          <Badge status={status} />
        </div>

        {/* Actions based on status */}
        <div className="flex flex-wrap items-center gap-2">
          {/* #2406: an INLINE return has its own capture/approve flow (PR-1c/1d) — never
              the STANDARD approve/reject actions, even if it were ever PENDING. */}
          {status === "PENDING" && staffActions && (
            <>
              <Button
                size="sm"
                leftIcon={<CheckCircle2 className="h-4 w-4" />}
                onClick={() => setIsApproveOpen(true)}
                loading={approveReturn.isPending}
              >
                Approve
              </Button>
              <Button
                size="sm"
                variant="danger-outline"
                leftIcon={<XCircle className="h-4 w-4" />}
                onClick={() => setIsRejectOpen(true)}
              >
                Reject
              </Button>
            </>
          )}

          {status === "APPROVED" && staffActions && (
            <>
              <Button
                size="sm"
                leftIcon={<Truck className="h-4 w-4" />}
                onClick={handleMarkInTransit}
                loading={markInTransit.isPending}
              >
                Mark In Transit
              </Button>
              <Button
                size="sm"
                variant="secondary"
                leftIcon={<SkipForward className="h-4 w-4" />}
                onClick={handleResolveWithoutReceiving}
                loading={markReceived.isPending}
              >
                Resolve without receiving
              </Button>
            </>
          )}

          {status === "IN_TRANSIT" && staffActions && (
            <>
              <Button
                size="sm"
                leftIcon={<PackageCheck className="h-4 w-4" />}
                onClick={handleMarkReceived}
                loading={markReceived.isPending}
              >
                Mark Received
              </Button>
              <Button
                size="sm"
                variant="secondary"
                leftIcon={<SkipForward className="h-4 w-4" />}
                onClick={handleResolveWithoutReceiving}
                loading={markReceived.isPending}
              >
                Resolve without receiving
              </Button>
            </>
          )}

          {status === "RECEIVED" && staffActions && (
            <Button
              size="sm"
              leftIcon={<RefreshCw className="h-4 w-4" />}
              onClick={() => setIsRefundOpen(true)}
            >
              Resolve Return
            </Button>
          )}

          {canUndoInline && !ret.cashPaid && seesStaffControls(user?.role) ? (
            undoAccess === "allowed" ? (
              <Button size="sm" variant="danger-outline" onClick={() => setIsUndoOpen(true)}>
                Undo this return
              </Button>
            ) : (
              <span className="text-sm text-navy/70">{UNDO_ACCESS_COPY[undoAccess]}</span>
            )
          ) : (
            status === "REFUNDED" && (
              <span className="text-sm italic text-navy/70">
                {paidOutInCash && seesStaffControls(user?.role)
                  ? REFUSED_COPY.cash
                  : "Return fully processed."}
              </span>
            )
          )}
          {status === "REFUNDED" && <RefundSlipAction returnId={ret.id} />}

          {status === "REJECTED" && (
            <span className="text-sm italic text-navy/70">This return was rejected.</span>
          )}

          {status === "CANCELLED" && (
            <span className="text-sm italic text-navy/70">This return was cancelled.</span>
          )}

          {canCancel && (
            <Button
              size="sm"
              variant="danger-outline"
              leftIcon={<Ban className="h-4 w-4" />}
              onClick={() => setIsCancelOpen(true)}
            >
              Cancel Return
            </Button>
          )}
        </div>
      </div>

      {/* SA-1060 PR-1: a held INLINE return waits here for staff to approve or reject it (renders nothing for any other return) */}
      <div className="space-y-3">
        {seesStaffControls(user?.role) && <HeldReturnActions ret={ret} />}
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
        {/* ── Main content (2/3) ── */}
        <div className="space-y-5 lg:col-span-2">
          {/* Detail card */}
          <Card>
            <div className="mb-6 grid grid-cols-1 gap-6 sm:grid-cols-2">
              <div>
                <p className="mb-1 text-xs font-semibold uppercase tracking-wider text-navy/70">
                  Customer
                </p>
                <p className="text-sm font-semibold text-navy">
                  {ret.customer?.businessName ?? "—"}
                </p>
                {ret.customer?.contactName && (
                  <p className="text-sm text-navy/70">{ret.customer.contactName}</p>
                )}
              </div>
              <div>
                <p className="mb-1 text-xs font-semibold uppercase tracking-wider text-navy/70">
                  Return Details
                </p>
                <p className="text-sm text-navy/70">
                  <span className="font-medium text-navy">Return #:</span> {ret.returnNumber}
                </p>
                {ret.order && (
                  <p className="text-sm text-navy/70">
                    <span className="font-medium text-navy">Order #:</span>{" "}
                    <Link
                      href={`/orders/${ret.orderId}`}
                      className="text-brand-500 hover:underline"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {ret.order.orderNumber}
                    </Link>
                  </p>
                )}
                <p className="text-sm text-navy/70">
                  <span className="font-medium text-navy">Reason:</span> {REASON_LABELS[ret.reason]}
                </p>
                <p className="text-sm text-navy/70">
                  <span className="font-medium text-navy">Submitted:</span> {fmtDate(ret.createdAt)}
                </p>
              </div>
            </div>

            {/* Notes */}
            {ret.notes && (
              <div className="mb-6 rounded-lg bg-surface-raised p-3">
                <p className="mb-1 text-xs font-semibold uppercase tracking-wider text-navy/70">
                  Notes
                </p>
                <p className="text-sm text-navy/70 whitespace-pre-line">{ret.notes}</p>
              </div>
            )}

            {/* Items table */}
            <div className="-mx-6 overflow-x-auto border-t border-surface-border">
              <table className="w-full min-w-[520px] text-sm">
                <thead className="border-b border-surface-border bg-surface-raised">
                  <tr>
                    <th className="px-6 py-2.5 text-left text-xs font-medium text-navy/70">
                      Product
                    </th>
                    {/* Return Qty first: at phone width it is the column on screen without a swipe. */}
                    <th className="px-4 py-2.5 text-center text-xs font-medium text-navy/70">
                      Return Qty
                    </th>
                    <th className="px-4 py-2.5 text-center text-xs font-medium text-navy/70">
                      Ordered Qty
                    </th>
                    <th className="px-4 py-2.5 text-left text-xs font-medium text-navy/70">
                      Condition / Notes
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-surface-border">
                  {ret.items.map((item) => (
                    <tr key={item.id} className="hover:bg-surface-raised">
                      <td className="px-6 py-3 font-medium text-navy">
                        {orderLineName(item) ?? item.productId}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-center font-semibold text-navy">
                        {returnedItemQtyText(item)}
                      </td>
                      <td className="px-4 py-3 text-center text-navy/70">
                        {item.line ? orderedItemQtyText(item.line) : `${item.orderedQty} pcs`}
                      </td>
                      <td className="px-4 py-3 text-navy/70">
                        {item.condition && (
                          <span className="mr-2 inline-flex items-center rounded-full bg-surface-raised px-2 py-0.5 text-xs font-medium text-navy">
                            {item.condition}
                          </span>
                        )}
                        {item.notes && <span className="text-xs text-navy/70">{item.notes}</span>}
                        {!item.condition && !item.notes && <span className="text-navy/30">—</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        </div>

        {/* ── Sidebar (1/3) ── */}
        <div className="space-y-4">
          {/* Status timeline */}
          <Card title="Status Timeline">
            <StatusTimeline currentStatus={status} logs={ret.logs} />
          </Card>

          {/* Resolution — how this return was settled with the customer.
              creditNoteId is part of the gate on purpose: returns refunded before the
              refundMethod/refundAmount/refundedAt columns shipped carry only creditNoteId
              (no backfill), and the credit-note link must still reach them. */}
          {(ret.refundMethod || ret.refundedAt || ret.creditNoteId) && (
            <Card title="Resolution">
              <dl className="space-y-2 text-sm">
                <div className="flex justify-between">
                  <dt className="text-navy/70">Method</dt>
                  <dd className="font-medium text-navy">
                    {ret.refundMethod ? REFUND_METHOD_LABELS[ret.refundMethod] : "—"}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-navy/70">Amount</dt>
                  <dd className="text-right font-medium text-navy">
                    {fmtMoney(ret.refundAmount)}
                    {!!ret.cashPaid &&
                      ` (${cashAndCredit(ret.cashPaid, Number(ret.refundAmount))})`}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-navy/70">Date</dt>
                  <dd className="font-medium text-navy">
                    {ret.refundedAt ? fmtDate(ret.refundedAt) : "—"}
                  </dd>
                </div>
                {ret.creditNoteId && (
                  <div className="flex justify-between border-t border-surface-border pt-2">
                    <dt className="text-navy/70">Credit memo</dt>
                    <dd>
                      <Link
                        href={`/credit-notes/${ret.creditNoteId}`}
                        className="font-mono text-brand-600 hover:underline"
                      >
                        {ret.creditNote?.creditNoteNumber ?? ret.creditNoteId}
                      </Link>
                    </dd>
                  </div>
                )}
              </dl>
            </Card>
          )}

          {/* Quick summary */}
          <Card>
            <dl className="space-y-2 text-sm">
              <div className="flex justify-between">
                <dt className="text-navy/70">Items</dt>
                <dd className="font-medium text-navy">{ret.items.length}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-navy/70">Total Return Qty</dt>
                <dd className="font-medium text-navy">
                  {ret.items.reduce((sum, i) => sum + Number(i.qty), 0)}
                </dd>
              </div>
              <div className="flex justify-between border-t border-surface-border pt-2">
                <dt className="text-navy/70">Reason</dt>
                <dd className="font-medium text-navy">{REASON_LABELS[ret.reason]}</dd>
              </div>
            </dl>
          </Card>
        </div>
      </div>

      {/* Modals */}
      <ResolveReturnModal
        isOpen={isRefundOpen}
        onClose={() => setIsRefundOpen(false)}
        onConfirm={handleResolveReturn}
        isPending={processRefund.isPending}
        refundEstimate={ret.refundEstimate}
        refundable={ret.refundable}
        cashLeft={ret.cashLeft}
        refundEstimateReason={ret.refundEstimateReason}
        tenderRequired={ret.order?.counterSale === true}
        walkIn={ret.customer?.isWalkIn === true}
      />

      <ConfirmActionModal
        isOpen={isApproveOpen}
        onClose={() => setIsApproveOpen(false)}
        onConfirm={handleApprove}
        title="Approve Return?"
        description={`Approve return ${ret.returnNumber}? The customer will be notified and the return will move to Approved status.`}
        confirmLabel="Approve Return"
        variant="primary"
        isPending={approveReturn.isPending}
      />

      <ConfirmActionModal
        isOpen={isRejectOpen}
        onClose={() => setIsRejectOpen(false)}
        onConfirm={handleReject}
        title="Reject Return?"
        description={`Return ${ret.returnNumber} will be marked as rejected. This action cannot be undone.`}
        confirmLabel="Reject Return"
        variant="danger"
        isPending={rejectReturn.isPending}
      />

      <ConfirmActionModal
        isOpen={isCancelOpen}
        onClose={() => setIsCancelOpen(false)}
        onConfirm={handleCancel}
        title="Cancel Return?"
        description={
          asksOffice
            ? "The office has already received these goods, so only they can cancel this return. Ask them?"
            : `Return ${ret.returnNumber} will be marked as cancelled. This action cannot be undone.${
                status === "RECEIVED"
                  ? " What this return put into stock goes out again. If the goods stay with you, use Resolve Return."
                  : ""
              }`
        }
        confirmLabel={asksOffice ? "Ask the office" : "Cancel Return"}
        closeLabel={asksOffice ? "Not now" : undefined}
        variant={asksOffice ? "primary" : "danger"}
        isPending={cancelReturn.isPending}
      />
      {isUndoOpen && (
        <UndoReturnSheet
          open
          onClose={() => setIsUndoOpen(false)}
          returnId={ret.id}
          creditNoteId={ret.creditNoteId}
          kind={isInline ? "INLINE" : "STANDARD"}
        />
      )}
    </div>
  );
}
