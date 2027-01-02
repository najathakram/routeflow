"use client";

import * as React from "react";
import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import {
  Ban,
  CheckCircle2,
  FileText,
  Loader2,
  Receipt,
  Search,
  Zap,
  AlertTriangle,
  Pencil,
} from "lucide-react";
import { Button, Badge, Card, Modal, cn, useToast, badgeStatusLabel } from "@routeflow/ui/web";
import { invoiceStatusWord } from "@routeflow/types";
import { usePageTitle } from "@/lib/page-title-context";
import {
  useCreditNote,
  useApplyCreditNote,
  useReadCreditNote,
  useVoidPreview,
  openCreditBalance,
} from "@/lib/api/credit-notes";
import {
  UNDO_ACCESS_COPY,
  UndoReturnSheet,
  useUndoReturnAccess,
} from "../../returns/_components/UndoReturnSheet";
import { SavedTryNotice } from "@/components/SavedTryNotice";
import {
  isSpentKey,
  pressAgainCopy,
  readSoon,
  type SavedTry,
  useNoticeWait,
} from "@/lib/create-key";
import { creditNoteErrorCopy, outcomeUnknown } from "@/lib/credit-note-error-copy";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { useInvoices } from "@/lib/api/invoices";
import { useIsoDate } from "@/lib/day-label";
import { fmt, fmtCalendarDate, fmtDate } from "@/lib/formatting";
import { DocumentLetterhead } from "@/components/DocumentLetterhead";
import { EditCreditNoteModal } from "./_components/EditCreditNoteModal";
import { VoidCreditNoteDialog } from "./_components/VoidCreditNoteDialog";
import { CreditMemoPaperActions } from "./_components/CreditMemoPaperActions";
import { RefundCreditSheet } from "@/components/refunds/RefundCreditSheet";
import { CreditUseLines } from "@/components/credits/CreditUseLines";
import { RefundLines } from "@/components/refunds/RefundLines";
import { appliedMemoWords } from "@/lib/refund-line";
import { useMayRefundMoney } from "@/lib/api/refunds";
import { AuditHistoryPanel } from "@/components/audit/AuditHistoryPanel";

// ─── Apply to Invoice modal ───────────────────────────────────────────────────

function ApplyToInvoiceModal({
  isOpen,
  onClose,
  onApply,
  customerId,
  isPending,
  preselectInvoiceId,
  firstTry,
}: {
  isOpen: boolean;
  onClose: () => void;
  onApply: (invoiceId: string) => void;
  customerId: string;
  isPending: boolean;
  /** R-1615: the invoice a memo was given "for"; chosen when it is one of the open invoices listed. */
  preselectInvoiceId?: string;
  firstTry: SavedTry | null;
}) {
  const [selectedInvoiceId, setSelectedInvoiceId] = React.useState("");
  const [error, setError] = React.useState("");

  // Scope by customer SERVER-side. This used to fetch the newest 100 invoices
  // TENANT-WIDE and filter client-side, so a customer whose invoices fell
  // outside that page got an empty list — the `<select>` never rendered, yet
  // submit still demanded an invoice ("asks for the invoice number, there's no
  // place to add it"). The sibling create modal already does it this way, and
  // so does mobile's picker.
  const { data: invoicesData, isLoading: invoicesLoading } = useInvoices({
    customerId,
    limit: 100,
  });
  const invoices = React.useMemo(() => {
    const all = invoicesData?.data ?? [];
    // Mirror the server's actual rule (credit-notes.service.ts rejects only
    // PAID / VOID / WRITTEN_OFF) rather than an allow-list. The old list also
    // hid DRAFT, so a customer whose only open invoice was a draft hit the
    // same dead end even once the query was scoped.
    return all.filter(
      (inv) => inv.status !== "PAID" && inv.status !== "VOID" && inv.status !== "WRITTEN_OFF",
    );
  }, [invoicesData]);

  React.useEffect(() => {
    if (isOpen) {
      setSelectedInvoiceId("");
      setError("");
    }
  }, [isOpen]);
  // R-1615: opened from "Use on INV-n": that invoice is already chosen once the list has it (never over a choice made).
  React.useEffect(() => {
    if (isOpen && preselectInvoiceId && invoices.some((inv) => inv.id === preselectInvoiceId)) {
      setSelectedInvoiceId((cur) => cur || preselectInvoiceId);
    }
  }, [isOpen, preselectInvoiceId, invoices]);

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedInvoiceId) {
      setError("Select an invoice to apply this credit memo to.");
      return;
    }
    setError("");
    onApply(selectedInvoiceId);
  }

  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Apply to invoice"
      description="Select an open invoice to apply this credit memo against."
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          {/* Never leave an enabled submit above a control that isn't there. */}
          <Button
            type="submit"
            form="apply-cn-form"
            loading={isPending}
            disabled={invoicesLoading || invoices.length === 0}
          >
            Apply credit memo
          </Button>
        </>
      }
    >
      <form id="apply-cn-form" onSubmit={handleSubmit} noValidate className="space-y-4">
        {firstTry && <SavedTryNotice saved={firstTry} />}
        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy/80">Invoice</label>
          {invoicesLoading ? (
            <p className="text-sm text-navy/70">Loading invoices…</p>
          ) : invoices.length === 0 ? (
            <div className="space-y-2">
              <p className="text-sm text-navy/70">
                This customer has no open invoices, so there is nothing to apply this credit memo
                against yet. It stays available and will be applied automatically to their next
                invoice.
              </p>
              {/* The customer page has an Invoices tab; /invoices has no
                  customerId filter, so linking there would silently ignore it. */}
              <Link
                href={`/customers/${customerId}`}
                className="inline-block text-sm font-medium text-brand-600 hover:underline"
              >
                View this customer&apos;s invoices
              </Link>
            </div>
          ) : (
            <select
              value={selectedInvoiceId}
              onChange={(e) => setSelectedInvoiceId(e.target.value)}
              className={cn(
                "h-10 w-full rounded-lg border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500",
                error ? "border-danger" : "border-surface-border",
              )}
            >
              <option value="">Select invoice…</option>
              {invoices.map((inv) => (
                <option key={inv.id} value={inv.id}>
                  {inv.invoiceNumber} — {fmt(Number(inv.balanceDue))} due (
                  {invoiceStatusWord(inv.status, inv.emailed)})
                </option>
              ))}
            </select>
          )}
          {error && <p className="mt-1 text-xs text-danger">{error}</p>}
        </div>
      </form>
    </Modal>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function CreditNoteDetailPage() {
  const params = useParams();
  const id = params.id as string;
  const router = useRouter();
  const isoDate = useIsoDate();
  const { setTitle } = usePageTitle();
  const { toast } = useToast();

  const { data: cn, isLoading, isError } = useCreditNote(id);
  const readMemo = useReadCreditNote(id);
  const applyCreditNote = useApplyCreditNote();
  // R-1615: "Use on INV-n" from the memo form lands here with the apply step open on that invoice.
  const applyTo = useSearchParams()?.get("applyTo") ?? undefined;

  const [isVoidOpen, setIsVoidOpen] = React.useState(false);
  const [isRefundOpen, setIsRefundOpen] = React.useState(false);
  const mayRefund = useMayRefundMoney();
  const [isApplyOpen, setIsApplyOpen] = React.useState(false);
  const [firstTry, setFirstTry] = React.useState<SavedTry | null>(null);
  const { waiting, waitFor, pressed } = useNoticeWait(isApplyOpen);
  const autoOpened = React.useRef(false);
  React.useEffect(() => {
    if (cn && applyTo && !autoOpened.current && cn.status === "ISSUED") {
      autoOpened.current = true;
      setIsApplyOpen(true);
    }
  }, [cn, applyTo]);
  // #2648: one Edit form for reason, expiry and amount (an amount change reissues the note).
  const [isEditOpen, setIsEditOpen] = React.useState(false);
  // B1660 (amendment A1): a memo that came from a return is undone from here, one click from where the clerk is.
  const [isUndoOpen, setIsUndoOpen] = React.useState(false);
  const voidPreview = useVoidPreview(id, !!cn && cn.status !== "VOID");
  const backingReturn =
    cn && cn.status !== "VOID" ? (voidPreview.data?.backingReturn ?? null) : null;
  // L3: hold Edit and Void until the preview settles (an error settles it), so they never flash and vanish.
  const previewSettled = !voidPreview.isLoading;
  const undoAccess = useUndoReturnAccess(backingReturn?.kind ?? "INLINE");

  React.useEffect(() => {
    if (cn) setTitle(cn.creditNoteNumber);
  }, [cn, setTitle]);

  if (isLoading) {
    return (
      <div className="flex items-center justify-center p-12">
        <Loader2 className="h-8 w-8 animate-spin text-navy/70" />
      </div>
    );
  }

  if (isError || !cn) {
    return (
      <div className="flex flex-col items-center gap-4 p-12 text-center">
        <p className="text-base font-medium text-navy">Credit memo not found.</p>
        <Button variant="secondary" href="/credit-notes">
          Back to credit memos
        </Button>
      </div>
    );
  }

  const status = cn.status;
  const words =
    status === "APPLIED"
      ? appliedMemoWords(cn.paidOut, cn.amountApplied)
      : { badge: null, sentence: "" };

  // P5-13: remaining balance + expiry — canonical predicate mirrors the API's
  // `amount - amountUsed` / computed-expiry filter. Applying is gated on !isExpired
  // regardless of status (an expired ISSUED note can never be applied again).
  const remaining = openCreditBalance(cn);
  const isExpired = !!cn.expiresAt && new Date(cn.expiresAt).getTime() <= Date.now();
  const canApply = status === "ISSUED" && !isExpired;

  // ── Action handlers ──────────────────────────────────────────────────────────

  const handleApply = async (invoiceId: string) => {
    setFirstTry(null);
    pressed.current = document.activeElement as HTMLElement;
    // `mutateAsync`: a per-call onError is dropped once staff leave the page, and the app-wide message is off for this save.
    try {
      await applyCreditNote.mutateAsync(
        { id: cn.id, invoiceId },
        {
          onSuccess: () => {
            setIsApplyOpen(false);
            toast({
              title: "Credit memo applied",
              description: `${cn.creditNoteNumber} has been applied to the invoice.`,
              variant: "success",
            });
          },
        },
      );
    } catch (err: unknown) {
      if (isSpentKey(err)) {
        // W-3715: another invoice was picked while the first answer was lost; the server names the first one
        const first = (err as { response: { data: { savedInvoiceId?: string } } }).response.data;
        const read = readSoon(readMemo()).then((memo) =>
          memo.uses?.find((u) => u.invoiceId === first.savedInvoiceId && u.status === "LIVE"),
        );
        const notice = read
          .catch(() => undefined)
          .then((use): SavedTry => ({
            text: `The first try was saved${use ? `: ${fmt(use.amount)} is on ${use.invoiceNumber}` : ""}. Your change isn't in it.`,
            link: use && { href: `/invoices/${use.invoiceId}`, text: "Open that invoice" },
          }));
        return setFirstTry(await waitFor(notice));
      }
      // B921 (owner rule: no raw server strings): the apply refusals carry a CREDIT_NOTE_* `body.code`;
      // the toast shows its FIXED copy (the same map mobile uses), never the server message.
      ownedErrorToast(toast, err, () => ({
        title: "Failed to apply credit memo",
        description: outcomeUnknown(err)
          ? pressAgainCopy("Apply credit memo")
          : creditNoteErrorCopy(err, genericToastCopy(err)),
        variant: "error",
      }));
    }
  };

  return (
    <div className="space-y-5 p-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-2xl font-bold text-navy">{cn.creditNoteNumber}</h2>
          <Badge status={status} label={words.badge ?? undefined} />
          {cn.autoApplied && (
            <span className="inline-flex items-center gap-1 rounded-full bg-brand-500/10 px-2 py-0.5 text-[11px] font-medium text-brand-600">
              <Zap className="h-3 w-3" /> Auto-applied
            </span>
          )}
          {isExpired && (
            <span className="inline-flex items-center gap-1 rounded-full bg-danger/10 px-2 py-0.5 text-[11px] font-medium text-danger">
              <AlertTriangle className="h-3 w-3" /> Expired
            </span>
          )}
          {backingReturn && (
            <p className="w-full text-sm text-navy/70">
              From return{" "}
              <Link
                href={`/returns/${backingReturn.id}`}
                className="font-medium text-accent-deep underline"
              >
                {backingReturn.returnNumber}
              </Link>
              .
            </p>
          )}
        </div>

        {/* Actions */}
        <div className="flex flex-wrap items-center gap-2">
          {backingReturn &&
            (undoAccess === "allowed" ? (
              <Button size="sm" onClick={() => setIsUndoOpen(true)}>
                Undo
              </Button>
            ) : (
              <span className="text-sm text-navy/70">{UNDO_ACCESS_COPY[undoAccess]}</span>
            ))}
          <CreditMemoPaperActions memo={cn} />
          {status !== "VOID" && !backingReturn && previewSettled && (
            <Button
              size="sm"
              variant="secondary"
              leftIcon={<Pencil className="h-4 w-4" />}
              onClick={() => setIsEditOpen(true)}
            >
              Edit
            </Button>
          )}
          {status === "ISSUED" && (
            <>
              <Button
                size="sm"
                variant={backingReturn ? "secondary" : undefined}
                leftIcon={<Receipt className="h-4 w-4" />}
                onClick={() => setIsApplyOpen(true)}
                disabled={!canApply}
                title={
                  isExpired
                    ? "This credit memo has expired and can no longer be applied."
                    : undefined
                }
              >
                Apply to invoice
              </Button>
              {mayRefund && !isExpired && remaining > 0.001 && (
                <Button size="sm" variant="secondary" onClick={() => setIsRefundOpen(true)}>
                  Refund
                </Button>
              )}
              {!backingReturn && previewSettled && (
                <Button
                  size="sm"
                  variant="danger-outline"
                  leftIcon={<Ban className="h-4 w-4" />}
                  onClick={() => setIsVoidOpen(true)}
                >
                  Void
                </Button>
              )}
            </>
          )}

          {(status === "APPLIED" || status === "VOID") && (
            <span className="text-sm italic text-navy/70">
              {status === "APPLIED" ? words.sentence : "This credit memo is void."}
            </span>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
        {/* ── Detail card (2/3) ── */}
        <div className="space-y-5 lg:col-span-2">
          <Card>
            {/* Letterhead */}
            <div className="mb-6 flex items-start justify-between gap-4">
              <div>
                <DocumentLetterhead />
              </div>
              <div className="text-right">
                <p className="font-display text-2xl text-navy">Credit memo</p>
                <p className="mt-1 font-mono text-sm text-navy/70">{cn.creditNoteNumber}</p>
              </div>
            </div>

            {/* Customer + Dates */}
            <div className="mb-6 grid grid-cols-2 gap-6 border-t border-surface-border pt-4">
              <div>
                <p className="mb-1 text-xs font-semibold uppercase tracking-wider text-navy/70">
                  Credit to
                </p>
                <p className="text-sm font-semibold text-navy">
                  {cn.customer?.businessName ?? "—"}
                </p>
                {cn.customer?.contactName && (
                  <p className="text-sm text-navy/70">{cn.customer.contactName}</p>
                )}
                {cn.customer?.address && (
                  <p className="mt-1 text-xs text-navy/70 whitespace-pre-line">
                    {cn.customer.address}
                  </p>
                )}
              </div>
              <div className="text-right">
                <p className="mb-1 text-xs font-semibold uppercase tracking-wider text-navy/70">
                  Details
                </p>
                <p className="text-sm text-navy/70">
                  <span className="font-medium text-navy">Issue Date:</span>{" "}
                  {isoDate(cn.issueDate ?? cn.createdAt)}
                </p>
                {cn.invoiceId && (
                  <p className="mt-1 text-sm text-navy/70">
                    {/* #2404: cn.invoiceId is the ORIGIN invoice; applications are InvoicePayments. */}
                    <span className="font-medium text-navy">Issued against invoice:</span>{" "}
                    <Link
                      href={`/invoices/${cn.invoiceId}`}
                      className="text-brand-600 hover:underline"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {cn.invoice?.invoiceNumber ?? cn.invoiceId}
                    </Link>
                  </p>
                )}
              </div>
            </div>

            {/* Amount row */}
            <div className="rounded-lg border border-surface-border bg-surface-raised px-6 py-4">
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-xs font-semibold uppercase tracking-wider text-navy/70">
                    Credit amount
                  </p>
                  <p className="mt-1 text-3xl font-bold text-navy">{fmt(Number(cn.amount))}</p>
                </div>
                <div className="flex h-12 w-12 items-center justify-center rounded-full bg-green-100">
                  <FileText className="h-6 w-6 text-green-600" />
                </div>
              </div>
            </div>

            {/* Reason — rendered live via the relation everywhere it's shown (order/invoice/PDF);
                edited through the Edit form (#2648). */}
            {cn.reason && (
              <div className="mt-6 border-t border-surface-border pt-4">
                <p className="mb-1 text-xs font-semibold uppercase tracking-wider text-navy/70">
                  Reason
                </p>
                <p className="text-sm text-navy/80 whitespace-pre-line">{cn.reason}</p>
              </div>
            )}

            {/* Notes */}
            {cn.notes && (
              <div className="mt-4 border-t border-surface-border pt-4">
                <p className="mb-1 text-xs font-semibold uppercase tracking-wider text-navy/70">
                  Notes
                </p>
                <p className="text-sm text-navy/70 whitespace-pre-line">{cn.notes}</p>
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
                  <Badge status={status} label={words.badge ?? undefined} />
                </dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-navy/70">Amount</dt>
                <dd className="font-bold text-navy">{fmt(Number(cn.amount))}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-navy/70">Applied</dt>
                <dd className="text-navy">{fmt(Number(cn.amountApplied ?? cn.amountUsed ?? 0))}</dd>
              </div>
              {(cn.paidOut ?? 0) > 0 && (
                <div className="flex justify-between">
                  <dt className="text-navy/70">Refunded</dt>
                  <dd className="text-navy">{fmt(cn.paidOut ?? 0)}</dd>
                </div>
              )}
              <div className="flex justify-between">
                <dt className="text-navy/70">Remaining</dt>
                <dd className={`font-semibold ${remaining > 0.001 ? "text-navy" : "text-navy/40"}`}>
                  {fmt(remaining)}
                </dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-navy/70">Issue Date</dt>
                <dd className="text-navy">{isoDate(cn.issueDate ?? cn.createdAt)}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-navy/70">Expires</dt>
                <dd className={isExpired ? "font-medium text-danger" : "text-navy"}>
                  {cn.expiresAt ? fmtCalendarDate(cn.expiresAt) : "Never"}
                </dd>
              </div>
              {cn.invoiceId && (
                <div className="flex justify-between">
                  <dt className="text-navy/70">Issued against</dt>
                  <dd>
                    <Link
                      href={`/invoices/${cn.invoiceId}`}
                      className="text-brand-600 hover:underline text-xs font-mono"
                    >
                      {cn.invoice?.invoiceNumber ?? cn.invoiceId}
                    </Link>
                  </dd>
                </div>
              )}
            </dl>

            {(cn.uses ?? []).length > 0 && (
              <div className="mt-3 border-t border-surface-border pt-3">
                <CreditUseLines lines={cn.uses} more={cn.usesMore} />
              </div>
            )}

            {(cn.refunds ?? []).length > 0 && (
              <div className="mt-3 border-t border-surface-border pt-3">
                <RefundLines lines={cn.refunds} />
              </div>
            )}

            {status === "ISSUED" && (
              <div className="mt-4 space-y-2">
                <Button
                  size="sm"
                  className="w-full"
                  leftIcon={<CheckCircle2 className="h-4 w-4" />}
                  onClick={() => setIsApplyOpen(true)}
                  disabled={!canApply}
                >
                  Apply to invoice
                </Button>
                {isExpired && (
                  <p className="text-xs text-danger">
                    This credit memo expired and can no longer be applied.
                  </p>
                )}
              </div>
            )}
          </Card>

          <Card title="Audit">
            <dl className="space-y-2 text-xs text-navy/70">
              <div className="flex justify-between">
                <dt>Created</dt>
                <dd>{fmtDate(cn.createdAt)}</dd>
              </div>
              <div className="flex justify-between">
                <dt>Last Updated</dt>
                <dd>{fmtDate(cn.updatedAt)}</dd>
              </div>
            </dl>
          </Card>
          <AuditHistoryPanel entityType="CreditNote" entityId={cn.id} />
        </div>
      </div>

      {/* Modals */}
      <VoidCreditNoteDialog
        open={isVoidOpen}
        onClose={() => setIsVoidOpen(false)}
        noteId={cn.id}
        noteNumber={cn.creditNoteNumber}
      />

      {mayRefund && (
        <RefundCreditSheet
          open={isRefundOpen}
          onClose={() => setIsRefundOpen(false)}
          source={{
            sourceKind: "CREDIT_NOTE",
            sourceId: cn.id,
            customerId: cn.customerId,
            customerName: cn.customer?.businessName ?? "the customer",
            available: remaining,
          }}
        />
      )}
      {status !== "VOID" && (
        <EditCreditNoteModal open={isEditOpen} onClose={() => setIsEditOpen(false)} note={cn} />
      )}
      {backingReturn && isUndoOpen && (
        <UndoReturnSheet
          open
          onClose={() => setIsUndoOpen(false)}
          returnId={backingReturn.id}
          creditNoteId={cn.id}
          from="memo"
          kind={backingReturn.kind}
        />
      )}

      <ApplyToInvoiceModal
        isOpen={isApplyOpen}
        onClose={() => {
          setIsApplyOpen(false);
          setFirstTry(null);
        }}
        onApply={handleApply}
        customerId={cn.customerId}
        isPending={applyCreditNote.isPending || waiting}
        preselectInvoiceId={applyTo}
        firstTry={firstTry}
      />
    </div>
  );
}
