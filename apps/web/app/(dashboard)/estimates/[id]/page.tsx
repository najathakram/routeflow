"use client";

import * as React from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import {
  ArrowLeft,
  Ban,
  CheckCircle2,
  Loader2,
  Mail,
  Pencil,
  RotateCcw,
  Send,
  ThumbsDown,
  ThumbsUp,
  FileText,
} from "lucide-react";
import { invoiceLineQtyText } from "@routeflow/pricing";
import { canMoveEstimate, estimateClosedLine, estimateRevisionTag } from "@routeflow/types";
import { Button, Badge, Card, Modal, cn, useToast } from "@routeflow/ui/web";
import { usePageTitle } from "@/lib/page-title-context";
import {
  useEstimate,
  useSendEstimate,
  useAcceptEstimate,
  useDeclineEstimate,
  useConvertEstimateToInvoice,
  useVoidEstimate,
  useRevertEstimateToDraft,
} from "@/lib/api/estimates";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { CreateEstimateModal } from "../EstimateFormModal";
import { SendEstimateDialog } from "./_components/SendEstimateDialog";
import { fmt, fmtCalendarDate, fmtDate } from "@/lib/formatting";
import { DocumentLetterhead } from "@/components/DocumentLetterhead";
import { useRestrictionWarningRetry } from "@/lib/use-restriction-warning-retry";
import { storedOrComputedLineSubtotal } from "@/lib/line-subtotal";
import { estimateTaxBasisNotice } from "@/lib/estimate-tax-basis";

// ─── Void confirm modal ───────────────────────────────────────────────────────

function VoidConfirmModal({
  isOpen,
  onClose,
  onConfirm,
  estimateNumber,
  isPending,
}: {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => void;
  estimateNumber: string;
  isPending: boolean;
}) {
  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Void this estimate?"
      description={`Estimate ${estimateNumber} will be marked as void. This action cannot be undone.`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          <Button variant="danger" onClick={onConfirm} loading={isPending}>
            Void estimate
          </Button>
        </>
      }
    >
      <p className="text-sm text-navy/70">
        Voiding this estimate will mark it as cancelled. The customer will no longer be able to
        accept it.
      </p>
    </Modal>
  );
}

// ─── Decline confirm ──────────────────────────────────────────────────────────

function DeclineConfirmModal({
  isOpen,
  onClose,
  onConfirm,
  estimateNumber,
  isPending,
}: {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => void;
  estimateNumber: string;
  isPending: boolean;
}) {
  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Decline this estimate?"
      description={`Estimate ${estimateNumber} will be marked as declined and closed.`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          <Button variant="danger" onClick={onConfirm} loading={isPending}>
            Decline estimate
          </Button>
        </>
      }
    >
      <p className="text-sm text-navy/70">Use this when the customer said no.</p>
    </Modal>
  );
}

// ─── Back-to-draft confirm (accepted quotes only) ─────────────────────────────

function RevertAcceptedModal({
  isOpen,
  onClose,
  onConfirm,
  estimateNumber,
  isPending,
}: {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => void;
  estimateNumber: string;
  isPending: boolean;
}) {
  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Move the accepted estimate back to draft?"
      description={`The customer accepted ${estimateNumber}. As a draft, it needs to be sent and accepted again.`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          <Button onClick={onConfirm} loading={isPending}>
            Back to draft
          </Button>
        </>
      }
    >
      <p className="text-sm text-navy/70">You can edit it, then send it again.</p>
    </Modal>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function EstimateDetailPage() {
  const params = useParams();
  const id = params.id as string;
  const router = useRouter();
  const { setTitle } = usePageTitle();
  const { toast } = useToast();

  const { data: estimate, isLoading, isError } = useEstimate(id);
  const sendEstimate = useSendEstimate();
  const acceptEstimate = useAcceptEstimate();
  const declineEstimate = useDeclineEstimate();
  const convertToInvoice = useConvertEstimateToInvoice();
  const rw = useRestrictionWarningRetry(); // row 510: staff warning + override dialog
  const voidEstimate = useVoidEstimate();
  const revertToDraft = useRevertEstimateToDraft();

  const [isVoidOpen, setIsVoidOpen] = React.useState(false);
  const [isDeclineOpen, setIsDeclineOpen] = React.useState(false);
  const [isEditOpen, setIsEditOpen] = React.useState(false);
  const [isRevertOpen, setIsRevertOpen] = React.useState(false);
  const [isEmailOpen, setIsEmailOpen] = React.useState(false);

  React.useEffect(() => {
    if (estimate) setTitle(estimate.estimateNumber);
  }, [estimate, setTitle]);

  if (isLoading) {
    return (
      <div className="flex items-center justify-center p-12">
        <Loader2 className="h-8 w-8 animate-spin text-navy/70" />
      </div>
    );
  }

  if (isError || !estimate) {
    return (
      <div className="flex flex-col items-center gap-4 p-12 text-center">
        <p className="text-base font-medium text-navy">Estimate not found.</p>
        <Button variant="secondary" href="/estimates">
          Back to estimates
        </Button>
      </div>
    );
  }

  const status = estimate.status;
  const subtotal = Number(estimate.subtotal);
  const tax = Number(estimate.taxAmount ?? 0);
  const total = Number(estimate.total);

  // ── Action handlers ──────────────────────────────────────────────────────────

  const handleSend = () => {
    sendEstimate.mutate(estimate.id, {
      onSuccess: () => {
        toast({
          title: "Estimate marked as sent",
          description: `${estimate.estimateNumber} is marked as sent. No email was sent.`,
          variant: "success",
        });
      },
      onError: () => {
        toast({
          title: "Failed to mark estimate as sent",
          description: "Please try again.",
          variant: "error",
        });
      },
    });
  };

  const handleAccept = () => {
    acceptEstimate.mutate(estimate.id, {
      onSuccess: () => {
        toast({
          title: "Estimate accepted",
          description: `${estimate.estimateNumber} has been marked as accepted.`,
          variant: "success",
        });
      },
      onError: () => {
        toast({
          title: "Failed to accept estimate",
          description: "Please try again.",
          variant: "error",
        });
      },
    });
  };

  const handleDecline = () => {
    declineEstimate.mutate(estimate.id, {
      onSuccess: () => {
        setIsDeclineOpen(false);
        toast({
          title: "Estimate declined",
          description: `${estimate.estimateNumber} has been marked as declined.`,
          variant: "info",
        });
      },
      onError: () => {
        toast({
          title: "Failed to decline estimate",
          description: "Please try again.",
          variant: "error",
        });
      },
    });
  };

  const handleConvert = () => {
    convertToInvoice.mutate(rw.attach(estimate.id), {
      onSuccess: (inv) => {
        // H5: the invoice is taxed at TODAY's rate and exempt flag; say so when that differs from the quote.
        const taxNotice = estimateTaxBasisNotice(inv?.taxBasis);
        toast({
          title: "Invoice created",
          description: `${estimate.estimateNumber} has been converted to an invoice.${taxNotice ? ` ${taxNotice}` : ""}`,
          variant: "success",
        });
        // B15-NAV: the server returns the created Invoice keyed `id` (not
        // `invoiceId`). Never navigate to /invoices/undefined — without an id,
        // stay here; the hook's onSuccess already refetches the estimate.
        const target = inv?.id ?? (inv as unknown as { invoiceId?: string } | undefined)?.invoiceId;
        if (target) router.push(`/invoices/${target}`);
      },
      onError: (err: unknown) => {
        if (rw.handle(err, handleConvert)) return; // row 510
        // B15: surface the server's rejection reason (e.g. "Estimate must be
        // ACCEPTED") instead of a fixed "Please try again." that hid why a
        // convert attempt failed. `message` may be a string or an array of
        // validation messages (class-validator's default shape).
        const serverMessage = (
          err as { response?: { data?: { message?: string | string[] } } } | undefined
        )?.response?.data?.message;
        const description = Array.isArray(serverMessage)
          ? serverMessage.join(", ")
          : (serverMessage ?? "Please try again.");
        toast({
          title: "Failed to convert estimate",
          description,
          variant: "error",
        });
      },
    });
  };

  const handleRevert = () => {
    revertToDraft.mutate(estimate.id, {
      onSuccess: () => {
        setIsRevertOpen(false);
        toast({
          title: "Back to draft",
          description: `${estimate.estimateNumber} is a draft again. Edit it, then mark it as sent.`,
          variant: "success",
        });
      },
      onError: (err: unknown) => {
        toast({
          title: "Couldn't move the estimate back to draft",
          description: genericToastCopy(err),
          variant: "error",
        });
      },
    });
  };

  const handleVoid = () => {
    voidEstimate.mutate(estimate.id, {
      onSuccess: () => {
        setIsVoidOpen(false);
        toast({
          title: "Estimate voided",
          description: `${estimate.estimateNumber} has been voided.`,
          variant: "info",
        });
      },
      onError: () => {
        toast({
          title: "Failed to void estimate",
          description: "Please try again.",
          variant: "error",
        });
      },
    });
  };

  // SA-1263: convert, revert and void read ESTIMATE_MOVES, the table the API claims with (no hand mirror).
  const canConvert = canMoveEstimate(status, "convert");
  // Wave E / imp-10b, L-072 (sibling-sweep find): dropped a comparison against a
  // phantom "EXPIRED" EstimateStatus value the schema has never had.
  const closedLine = estimateClosedLine(status);
  // A sent or accepted quote can be revised: back to draft, edit, send again.
  const canRevert = canMoveEstimate(status, "revert");
  // Void closes an open quote; a converted, declined or voided one has no move.
  const canVoid = canMoveEstimate(status, "void");
  const revTag = estimateRevisionTag(status, estimate.revision);

  return (
    <div className="space-y-5 p-6">
      {/* Back */}
      <Link
        href="/estimates"
        className="flex items-center gap-1.5 text-sm text-navy/70 hover:text-navy transition-colors"
      >
        <ArrowLeft className="h-4 w-4" />
        Estimates
      </Link>

      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-center gap-3">
          <h2 className="text-2xl font-bold text-navy">{estimate.estimateNumber}</h2>
          <Badge status={status} />
          {revTag && <span className="text-sm text-navy/70">{revTag}</span>}
        </div>

        {/* Actions */}
        <div className="flex flex-wrap items-center gap-2">
          {status === "DRAFT" && (
            <>
              <Button
                size="sm"
                variant="secondary"
                leftIcon={<Pencil className="h-4 w-4" />}
                onClick={() => setIsEditOpen(true)}
              >
                Edit
              </Button>
              <Button
                size="sm"
                leftIcon={<Mail className="h-4 w-4" />}
                onClick={() => setIsEmailOpen(true)}
              >
                Email estimate
              </Button>
              <Button
                size="sm"
                variant="secondary"
                leftIcon={<Send className="h-4 w-4" />}
                onClick={handleSend}
                loading={sendEstimate.isPending}
              >
                Mark as sent
              </Button>
            </>
          )}

          {status === "SENT" && (
            <>
              <Button
                size="sm"
                variant="secondary"
                leftIcon={<Mail className="h-4 w-4" />}
                onClick={() => setIsEmailOpen(true)}
              >
                Email estimate
              </Button>
              <Button
                size="sm"
                leftIcon={<ThumbsUp className="h-4 w-4" />}
                onClick={handleAccept}
                loading={acceptEstimate.isPending}
              >
                Mark accepted
              </Button>
              <Button
                size="sm"
                variant="secondary"
                leftIcon={<ThumbsDown className="h-4 w-4" />}
                onClick={() => setIsDeclineOpen(true)}
                loading={declineEstimate.isPending}
              >
                Mark declined
              </Button>
            </>
          )}

          {canConvert && (
            <Button
              size="sm"
              leftIcon={<FileText className="h-4 w-4" />}
              onClick={handleConvert}
              loading={convertToInvoice.isPending}
            >
              Convert to invoice
            </Button>
          )}

          {canRevert && (
            <Button
              size="sm"
              variant="secondary"
              leftIcon={<RotateCcw className="h-4 w-4" />}
              // An accepted quote is the customer's yes: confirm before undoing it. A sent one moves at once.
              onClick={() => (status === "ACCEPTED" ? setIsRevertOpen(true) : handleRevert())}
              loading={revertToDraft.isPending}
            >
              Back to draft
            </Button>
          )}

          {status === "CONVERTED" && estimate.invoiceId && (
            <Button
              size="sm"
              variant="secondary"
              leftIcon={<FileText className="h-4 w-4" />}
              href={`/invoices/${estimate.invoiceId}`}
            >
              View invoice
            </Button>
          )}

          {closedLine && <span className="text-sm italic text-navy/70">{closedLine}</span>}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
        {/* ── Estimate preview (2/3) ── */}
        <div className="space-y-5 lg:col-span-2">
          <Card>
            {/* Letterhead */}
            <div className="mb-6 flex items-start justify-between gap-4">
              <div>
                <DocumentLetterhead />
              </div>
              <div className="text-right">
                <p className="font-display text-2xl text-navy">Estimate</p>
                <p className="mt-1 font-mono text-sm text-navy/70">{estimate.estimateNumber}</p>
              </div>
            </div>

            {/* Customer + Dates */}
            <div className="mb-6 grid grid-cols-2 gap-6 border-t border-surface-border pt-4">
              <div>
                <p className="mb-1 text-xs font-semibold uppercase tracking-wider text-navy/70">
                  Prepared for
                </p>
                <p className="text-sm font-semibold text-navy">
                  {estimate.customer?.businessName ?? "—"}
                </p>
                {estimate.customer?.contactName && (
                  <p className="text-sm text-navy/70">{estimate.customer.contactName}</p>
                )}
                {estimate.customer?.address && (
                  <p className="mt-1 text-xs text-navy/70 whitespace-pre-line">
                    {estimate.customer.address}
                  </p>
                )}
              </div>
              <div className="text-right">
                <p className="mb-1 text-xs font-semibold uppercase tracking-wider text-navy/70">
                  Estimate details
                </p>
                <p className="text-sm text-navy/70">
                  <span className="font-medium text-navy">Issue date:</span>{" "}
                  {fmtCalendarDate(estimate.issueDate ?? estimate.createdAt)}
                </p>
                <p className="text-sm text-navy/70">
                  <span className="font-medium text-navy">Valid until:</span>{" "}
                  {fmtCalendarDate((estimate as any).expiresAt ?? (estimate as any).expiryDate)}
                </p>
              </div>
            </div>

            {/* Line items */}
            <div className="-mx-6 overflow-x-auto">
              <table className="min-w-[480px] w-full text-sm">
                <thead className="border-b border-surface-border bg-surface-raised">
                  <tr>
                    <th className="px-6 py-2.5 text-left text-xs font-medium text-navy/70">
                      Description
                    </th>
                    <th className="px-4 py-2.5 text-right text-xs font-medium text-navy/70">Qty</th>
                    <th className="px-4 py-2.5 text-right text-xs font-medium text-navy/70">
                      Unit price
                    </th>
                    <th className="px-6 py-2.5 text-right text-xs font-medium text-navy/70">
                      Amount
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-surface-border">
                  {estimate.items.map((item) => (
                    <tr key={item.id} className="hover:bg-surface-raised">
                      <td className="px-6 py-3 text-navy">{item.description}</td>
                      <td className="px-4 py-3 text-right text-navy/70">
                        {invoiceLineQtyText(item)}
                      </td>
                      <td className="px-4 py-3 text-right text-navy/70">
                        {fmt(Number(item.unitPrice))}
                      </td>
                      <td className="px-6 py-3 text-right font-medium text-navy">
                        {/* Stored line subtotal is authoritative (boxed-aware, rounded via
                            pricing.ts). NEVER re-derive qty*unitPrice — it over-charges boxed
                            lines by unitsPerBox. */}
                        {fmt(storedOrComputedLineSubtotal(item))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Totals footer */}
            <div className="mt-4 border-t border-surface-border pt-4">
              <div className="ml-auto w-56 space-y-2 text-sm">
                <div className="flex justify-between text-navy/70">
                  <span>Subtotal</span>
                  <span>{fmt(subtotal)}</span>
                </div>
                <div className="flex justify-between text-navy/70">
                  <span>Tax</span>
                  <span>{fmt(tax)}</span>
                </div>
                <div className="flex justify-between border-t border-surface-border pt-2 text-base font-bold text-navy">
                  <span>Total</span>
                  <span>{fmt(total)}</span>
                </div>
              </div>
            </div>

            {/* Notes */}
            {estimate.notes && (
              <div className="mt-4 border-t border-surface-border pt-4">
                <p className="mb-1 text-xs font-semibold uppercase tracking-wider text-navy/70">
                  Notes
                </p>
                <p className="text-sm text-navy/70 whitespace-pre-line">{estimate.notes}</p>
              </div>
            )}
            {estimate.terms && (
              <div className="mt-4 border-t border-surface-border pt-4">
                <p className="mb-1 text-xs font-semibold uppercase tracking-wider text-navy/70">
                  Terms
                </p>
                <p className="text-sm text-navy/70 whitespace-pre-line">{estimate.terms}</p>
              </div>
            )}
          </Card>
        </div>

        {/* ── Sidebar (1/3) ── */}
        <div className="space-y-4">
          <Card title="Summary">
            <dl className="space-y-3 text-sm">
              <div className="flex justify-between">
                <dt className="text-navy/70">Status</dt>
                <dd>
                  <Badge status={status} />
                </dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-navy/70">Subtotal</dt>
                <dd className="text-navy">{fmt(subtotal)}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-navy/70">Tax</dt>
                <dd className="text-navy">{fmt(tax)}</dd>
              </div>
              <div className="flex justify-between border-t border-surface-border pt-2 font-bold text-navy">
                <dt>Total</dt>
                <dd>{fmt(total)}</dd>
              </div>
            </dl>
          </Card>

          <Card title="Dates">
            <dl className="space-y-2 text-sm">
              <div className="flex justify-between">
                <dt className="text-navy/70">Issue date</dt>
                <dd className="text-navy">
                  {fmtCalendarDate(estimate.issueDate ?? estimate.createdAt)}
                </dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-navy/70">Valid until</dt>
                <dd className="text-navy">
                  {fmtCalendarDate((estimate as any).expiresAt ?? (estimate as any).expiryDate)}
                </dd>
              </div>
            </dl>
          </Card>

          <Card title="Audit">
            <dl className="space-y-2 text-xs text-navy/70">
              <div className="flex justify-between">
                <dt>Created</dt>
                <dd>{fmtDate(estimate.createdAt)}</dd>
              </div>
              <div className="flex justify-between">
                <dt>Last updated</dt>
                <dd>{fmtDate(estimate.updatedAt)}</dd>
              </div>
            </dl>
          </Card>

          {canVoid && (
            <div className="pt-1">
              <button
                onClick={() => setIsVoidOpen(true)}
                className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-red-200 px-3 py-2 text-sm font-medium text-red-600 hover:bg-red-50 transition-colors"
              >
                <Ban className="h-4 w-4" />
                Void estimate
              </button>
            </div>
          )}

          {status === "ACCEPTED" && (
            <div className="rounded-lg border border-green-200 bg-green-50 p-3">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="h-5 w-5 text-green-600" />
                <p className="text-sm font-medium text-green-800">Customer accepted</p>
              </div>
              <p className="mt-1 text-xs text-green-700">
                This estimate has been accepted. Convert it to an invoice to proceed.
              </p>
            </div>
          )}
        </div>
      </div>

      {/* Modals */}
      <VoidConfirmModal
        isOpen={isVoidOpen}
        onClose={() => setIsVoidOpen(false)}
        onConfirm={handleVoid}
        estimateNumber={estimate.estimateNumber}
        isPending={voidEstimate.isPending}
      />
      <DeclineConfirmModal
        isOpen={isDeclineOpen}
        onClose={() => setIsDeclineOpen(false)}
        onConfirm={handleDecline}
        estimateNumber={estimate.estimateNumber}
        isPending={declineEstimate.isPending}
      />
      <RevertAcceptedModal
        isOpen={isRevertOpen}
        onClose={() => setIsRevertOpen(false)}
        onConfirm={handleRevert}
        estimateNumber={estimate.estimateNumber}
        isPending={revertToDraft.isPending}
      />
      {(status === "DRAFT" || status === "SENT") && (
        <SendEstimateDialog
          estimate={estimate}
          open={isEmailOpen}
          onClose={() => setIsEmailOpen(false)}
        />
      )}
      {status === "DRAFT" && (
        <CreateEstimateModal
          isOpen={isEditOpen}
          onClose={() => setIsEditOpen(false)}
          onSuccess={() => setIsEditOpen(false)}
          estimate={estimate}
        />
      )}
      {rw.dialog}
    </div>
  );
}
