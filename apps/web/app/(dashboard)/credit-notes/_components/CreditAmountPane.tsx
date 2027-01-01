"use client";

// ─── "Just an amount": today's credit note form, moved out of credit-notes/page.tsx (B1660 PR-3b) ──────────────────
//
// The invoice picker, "split per invoice line", amount, reason and expires are the old CreateCreditNoteModal's body as it
// was; the customer picker and the Modal now belong to CreditMemoForm. What is new: the confirm step ("Give Acme $708.00
// credit?"), which adds "This is more than Acme owes" above the open balance. It posts today's POST /credit-notes.
import * as React from "react";
import { ShieldCheck } from "lucide-react";
import { Button, cn, useToast } from "@routeflow/ui/web";
import type { MemoAutoApplyResult } from "@routeflow/types";
import { useCreateCreditNote } from "@/lib/api/credit-notes";
import { SavedTryNotice } from "@/components/SavedTryNotice";
import {
  changedMemoTry,
  FIRST_TRY_SAVED,
  isSpentKey,
  pressAgainCopy,
  type SavedTry,
  useNoticeWait,
} from "@/lib/create-key";
import {
  creditNoteErrorCopy,
  isExcessBoundRefusal,
  outcomeUnknown,
} from "@/lib/credit-note-error-copy";
import { isInvoiceStale } from "@/lib/invoice-stale";
import { memoPlanGateLine } from "./memo-plan-gate";
import { useInvoice } from "@/lib/api/invoices";
import { useInvalidFocus } from "@/lib/form-errors";
import { fmt } from "@/lib/formatting";

interface CreateFormState {
  amount: string;
  reason: string;
  /** P5-13: optional — after this date the credit is excluded from the wallet
   *  and can never be applied. */
  expiresAt: string;
}

const EMPTY_FORM: CreateFormState = { amount: "", reason: "", expiresAt: "" };

export function CreditAmountPane({
  customer,
  invoiceId,
  invoiceNumber,
  onConfirmingChange,
  onCancel,
  onCreated,
  autoApplyLine,
  initialAmount,
  initialReason,
  idempotencyKey,
  excessBound,
  onExcessRefused,
  expectedInvoiceUpdatedAt,
  describeCreated,
}: {
  customer: { id: string; businessName: string; openBalance?: number };
  /** R-1610: the invoice the form's one "For invoice" field holds ("" = none). The pane has no picker of its own. */
  invoiceId: string;
  /** R-1613: its number, named in the confirm sentence when an invoice is set. */
  invoiceNumber?: string;
  /** R-1613: told when the confirm step opens or closes, so the host can lock "For invoice" meanwhile. */
  onConfirmingChange?: (confirming: boolean) => void;
  onCancel: () => void;
  /** What the save-time pass answered, when it ran (R-1616): the host words it. */
  onCreated: (
    creditNoteId: string,
    autoApplyResult?: MemoAutoApplyResult,
    creditNoteNumber?: string,
    forInvoiceId?: string | null,
    replayed?: boolean,
  ) => void;
  /** W-1722: a line under the success toast, from the created memo (the saved `invoiceId`, not the form's state). */
  describeCreated?: (cn: {
    invoiceId?: string | null;
  }) => string | undefined | Promise<string | undefined>;
  /** R-1616: the one line under Save when "Automatically apply credits" is on; null/absent = nothing to say. */
  autoApplyLine?: string | null;
  /** W-1722: the server's figure to open on, shown as given (editable); absent = an empty amount. */
  initialAmount?: number;
  /** W-1722: the text to open the reason on (editable). */
  initialReason?: string;
  /** W-1722: sent as `Idempotency-Key` on the create, so a retry of one prompt makes one memo. */
  idempotencyKey?: string;
  /**
   * W-1884: this memo is for the cash paid beyond `overTotal` (the invoice total the edit review showed). It caps the amount at
   * `max` (the server's figure) AND is sent as `excessOverTotal`, so the screen never caps without the server checking. Only
   * applies with an invoice; absent = no cap.
   */
  excessBound?: { max: number; overTotal: number };
  /** W-1884: told when the server refused the amount as more than the uncredited excess, so the host can re-run its preview. */
  onExcessRefused?: () => void;
  /** W-1722: the invoice's `updatedAt` as the caller saw it; sent only with an invoice (the server needs both). */
  expectedInvoiceUpdatedAt?: string;
}) {
  const { toast } = useToast();
  const bound = invoiceId ? excessBound : undefined; // the server needs an invoice for the bound, so the cap goes with it
  const createCreditNote = useCreateCreditNote({ localErrorToast: true }); // a refusal is said in the pane, not in a toast
  const [form, setForm] = React.useState<CreateFormState>({
    ...EMPTY_FORM,
    amount: initialAmount != null ? String(initialAmount) : "",
    reason: initialReason ?? "",
  });
  // Keyed by form field, or by invoice line id for a line's own amount.
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const focusInvalid = useInvalidFocus();
  const [confirming, setConfirming] = React.useState(false);
  const [settling, setSettling] = React.useState(false); // the host's re-read after the create is still out
  const [refusal, setRefusal] = React.useState("");
  const [firstTry, setFirstTry] = React.useState<SavedTry | null>(null);
  const { waiting, waitFor } = useNoticeWait(true);
  React.useEffect(() => {
    onConfirmingChange?.(confirming);
    return () => onConfirmingChange?.(false);
  }, [confirming, onConfirmingChange]);
  // The buttons stick over the end of a long form: bring the confirm question, or the server's refusal, into view.
  const askRef = React.useRef<HTMLDivElement>(null);
  const refusalRef = React.useRef<HTMLParagraphElement>(null);
  React.useEffect(() => {
    (askRef.current ?? refusalRef.current)?.scrollIntoView?.({ block: "center" });
  }, [confirming, refusal]);
  // Line linkage: which invoice lines this credit applies to (drives the regulated
  // ledger reversal). Keyed by invoiceItemId. Empty selection => lump-sum credit.
  const [lineSel, setLineSel] = React.useState<Record<string, boolean>>({});
  const [lineAmt, setLineAmt] = React.useState<Record<string, string>>({});

  // The selected invoice's lines (for the line picker).
  const { data: invoiceDetail } = useInvoice(invoiceId);
  const invoiceItems = React.useMemo(
    () => (invoiceId ? (invoiceDetail?.items ?? []) : []),
    [invoiceDetail, invoiceId],
  );
  const selectedLines = invoiceItems.filter((it) => lineSel[it.id]);
  const hasLineSelection = selectedLines.length > 0;
  const linesTotal = React.useMemo(
    () => selectedLines.reduce((s, it) => s + (parseFloat(lineAmt[it.id] ?? "") || 0), 0),
    [selectedLines, lineAmt],
  );

  // Reset line selection whenever the chosen invoice changes; prefill each line's
  // credit amount with its full subtotal.
  React.useEffect(() => {
    setLineSel({});
    setLineAmt(
      Object.fromEntries(invoiceItems.map((it) => [it.id, String(Number(it.subtotal ?? 0))])),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [invoiceId, invoiceItems.length]);

  function validate() {
    const e: Record<string, string> = {};
    if (hasLineSelection) {
      for (const it of selectedLines) {
        const a = parseFloat(lineAmt[it.id] ?? "");
        if (isNaN(a) || a <= 0) e[it.id] = "Each selected line needs an amount greater than 0.";
        else if (a > Number(it.subtotal ?? 0) + 0.001)
          e[it.id] = "A line credit can't exceed its line total.";
      }
    } else {
      const amt = parseFloat(form.amount);
      if (!form.amount || isNaN(amt) || amt <= 0) e.amount = "Enter an amount greater than 0.";
    }
    if (Object.keys(e).length === 0 && bound && amount > bound.max)
      e[selectedLines[0]?.id ?? "amount"] = `The most you can credit here is ${fmt(bound.max)}.`;
    if (form.expiresAt) {
      const d = new Date(form.expiresAt);
      if (isNaN(d.getTime()) || d.getTime() <= Date.now()) {
        e.expiresAt = "Expiry date must be in the future.";
      }
    }
    return e;
  }

  const amount = hasLineSelection ? Number(linesTotal.toFixed(2)) : parseFloat(form.amount);

  function handleContinue(e: React.FormEvent) {
    e.preventDefault();
    const errs = validate();
    setErrors(errs);
    setRefusal("");
    setFirstTry(null);
    if (Object.keys(errs).length === 0) setConfirming(true);
    else focusInvalid(Object.values(errs).map((message) => ({ message })));
  }

  function handleGive() {
    if (settling) return;
    createCreditNote.mutate(
      {
        customerId: customer.id,
        invoiceId: invoiceId || undefined,
        amount,
        items: hasLineSelection
          ? selectedLines.map((it) => ({
              invoiceItemId: it.id,
              amount: Number((parseFloat(lineAmt[it.id] ?? "0") || 0).toFixed(2)),
            }))
          : undefined,
        reason: form.reason.trim() || undefined,
        // issueDate/notes are deliberately NOT sent: they have no CreditNote columns and
        // the server only tolerates them so in-flight old bundles don't 400. Sending them
        // from new code would keep that deprecation alive forever.
        expiresAt: form.expiresAt ? new Date(form.expiresAt).toISOString() : undefined,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        ...(invoiceId && expectedInvoiceUpdatedAt ? { expectedInvoiceUpdatedAt } : {}),
        ...(bound ? { excessOverTotal: bound.overTotal } : {}),
      },
      {
        onSuccess: (cn) => {
          const finish = (description?: string) => {
            setSettling(false);
            const memo = cn.creditNoteNumber ? `Credit memo ${cn.creditNoteNumber}` : "Credit memo";
            toast({
              title: `${memo} ${cn.replayed ? "was already saved" : "created"}`,
              description: cn.replayed
                ? [FIRST_TRY_SAVED, description].filter(Boolean).join(" ")
                : description,
              variant: "success",
            });
            onCreated(cn.id, cn.autoApplyResult, cn.creditNoteNumber, cn.invoiceId, cn.replayed);
          };
          // W-1722: a host's line may need the server's answer after the create, so it is awaited (a failed read says
          // nothing); with no host line the toast stays synchronous as before.
          if (!describeCreated) return finish();
          setSettling(true);
          Promise.resolve(describeCreated(cn))
            .catch(() => undefined)
            .then(finish);
        },
        onError: (err) => {
          setConfirming(false);
          if (isSpentKey(err)) return void waitFor(changedMemoTry(err, amount)).then(setFirstTry);
          if (bound && isExcessBoundRefusal(err)) onExcessRefused?.();
          setRefusal(
            memoPlanGateLine(err) ??
              (isInvoiceStale(err)
                ? "This invoice changed after you opened it. Go back and review it again."
                : null) ??
              (outcomeUnknown(err) ? pressAgainCopy("Continue, then Give credit,") : null) ??
              creditNoteErrorCopy(err, "Couldn't create the credit memo. Please try again."),
          );
        },
      },
    );
  }

  const inputCls = (err?: string) =>
    cn(
      "h-10 w-full rounded-lg border bg-white px-3 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500",
      err ? "border-danger" : "border-surface-border",
    );

  if (confirming) {
    const owed = customer.openBalance;
    return (
      <div className="space-y-4">
        <div ref={askRef} className="scroll-mb-16 space-y-4">
          <p className="text-base font-semibold text-navy">
            {`Give ${customer.businessName} ${fmt(amount)} credit${invoiceId && invoiceNumber ? ` for ${invoiceNumber}` : ""}?`}
          </p>
          {owed !== undefined && amount > owed && (
            <p className="text-sm text-navy/80">
              {`This is more than ${customer.businessName} owes (${fmt(owed)}).`}
            </p>
          )}
        </div>
        <div className="sticky bottom-0 flex justify-end gap-2 bg-white py-1">
          <Button
            variant="secondary"
            onClick={() => setConfirming(false)}
            disabled={createCreditNote.isPending}
          >
            Back
          </Button>
          <Button onClick={handleGive} loading={createCreditNote.isPending || settling}>
            Give credit
          </Button>
        </div>
        {autoApplyLine && (
          <p data-testid="auto-apply-line" className="text-sm text-navy/80">
            {autoApplyLine}
          </p>
        )}
      </div>
    );
  }

  return (
    <form
      onSubmit={handleContinue}
      noValidate
      className="space-y-4 [&_input]:scroll-mb-16 [&_textarea]:scroll-mb-16"
    >
      {/* Line picker — attribute the credit to specific invoice lines. Selecting a
          regulated line reverses its category tax in the regulated ledger. */}
      {invoiceId && invoiceItems.length > 0 && (
        <div className="rounded-lg border border-surface-border bg-surface-raised/40 p-3">
          <div className="mb-2 flex items-center justify-between">
            <label className="text-sm font-medium text-navy/80">Credit specific lines</label>
            <span className="text-xs text-navy/60">
              {hasLineSelection ? `${selectedLines.length} selected` : "optional"}
            </span>
          </div>
          <div className="space-y-1.5">
            {invoiceItems.map((it) => {
              const checked = !!lineSel[it.id];
              const lineError = checked ? errors[it.id] : undefined;
              const regulated = !!it.trackedCategoryId;
              return (
                <div
                  key={it.id}
                  className={cn(
                    "flex items-center gap-2 rounded-md border px-2.5 py-2",
                    checked ? "border-brand-500 bg-white" : "border-surface-border bg-white/60",
                  )}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(e) => setLineSel((s) => ({ ...s, [it.id]: e.target.checked }))}
                    className="h-4 w-4 rounded border-surface-border text-brand-500 focus:ring-brand-500"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-sm text-navy">{it.description}</span>
                      {regulated && (
                        <span className="inline-flex flex-shrink-0 items-center gap-1 rounded-full bg-accent-deep/10 px-1.5 py-0.5 text-[10px] font-medium text-accent-deep">
                          <ShieldCheck className="h-3 w-3" /> Regulated
                        </span>
                      )}
                    </div>
                    <span className="text-xs text-navy/50">
                      {Number(it.qty)} × · line {fmt(Number(it.subtotal ?? 0))}
                    </span>
                    {lineError && <p className="mt-1 text-xs text-danger">{lineError}</p>}
                  </div>
                  <div className="relative w-24 flex-shrink-0">
                    <span className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-xs text-navy/40">
                      $
                    </span>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      disabled={!checked}
                      aria-label={`Amount for ${it.description}`}
                      aria-invalid={!!lineError}
                      value={lineAmt[it.id] ?? ""}
                      onChange={(e) => setLineAmt((a) => ({ ...a, [it.id]: e.target.value }))}
                      className={cn(
                        "h-8 w-full rounded-md border bg-white pl-5 pr-2 text-right text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500 disabled:opacity-50",
                        lineError ? "border-danger" : "border-surface-border",
                      )}
                    />
                  </div>
                </div>
              );
            })}
          </div>
          {hasLineSelection && (
            <p className="mt-2 flex items-center gap-1.5 text-xs text-navy/60">
              <ShieldCheck className="h-3.5 w-3.5 flex-shrink-0 text-accent-deep" />
              Credits on regulated lines reverse category tax and post to the category ledger.
            </p>
          )}
        </div>
      )}

      {/* Amount — derived from selected lines, or a free lump sum when none are picked. */}
      <div>
        <label htmlFor="memo-amount" className="mb-1.5 block text-sm font-medium text-navy/80">
          Amount ($)
        </label>
        {hasLineSelection ? (
          <div className="flex h-10 w-full items-center justify-between rounded-lg border border-surface-border bg-surface-raised px-3 text-sm">
            <span className="text-navy/60">
              Sum of {selectedLines.length} selected line{selectedLines.length === 1 ? "" : "s"}
            </span>
            <span className="money font-semibold text-navy">{fmt(linesTotal)}</span>
          </div>
        ) : (
          <input
            id="memo-amount"
            type="number"
            step="0.01"
            min="0.01"
            placeholder="0.00"
            value={form.amount}
            onChange={(e) => setForm((f) => ({ ...f, amount: e.target.value }))}
            aria-invalid={!!errors.amount}
            className={inputCls(errors.amount)}
          />
        )}
        {errors.amount && <p className="mt-1 text-xs text-danger">{errors.amount}</p>}
      </div>

      {/* Reason */}
      <div>
        <label htmlFor="memo-reason" className="mb-1.5 block text-sm font-medium text-navy/80">
          Why? <span className="text-navy/70">(optional)</span>
        </label>
        <textarea
          id="memo-reason"
          rows={3}
          placeholder="Reason for credit…"
          value={form.reason}
          onChange={(e) => setForm((f) => ({ ...f, reason: e.target.value }))}
          className="w-full resize-none rounded-lg border border-surface-border bg-white px-3 py-2 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
        />
      </div>

      {/* Expires (optional) */}
      <div>
        <label htmlFor="memo-expires" className="mb-1.5 block text-sm font-medium text-navy/80">
          Expires <span className="text-navy/70">(optional)</span>
        </label>
        <input
          id="memo-expires"
          type="date"
          min={new Date(Date.now() + 86400000).toISOString().slice(0, 10)}
          value={form.expiresAt}
          onChange={(e) => setForm((f) => ({ ...f, expiresAt: e.target.value }))}
          aria-invalid={!!errors.expiresAt}
          className={inputCls(errors.expiresAt)}
        />
        {errors.expiresAt && <p className="mt-1 text-xs text-danger">{errors.expiresAt}</p>}
        <p className="mt-1 text-xs text-navy/60">
          After this date the credit is excluded from the wallet and can no longer be applied.
        </p>
      </div>

      {firstTry && <SavedTryNotice saved={firstTry} />}
      {refusal && (
        <p ref={refusalRef} role="alert" className="scroll-mb-16 text-sm text-danger">
          {refusal}
        </p>
      )}
      <div className="sticky bottom-0 flex justify-end gap-2 bg-white py-1">
        <Button variant="secondary" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" loading={waiting}>
          Continue
        </Button>
      </div>
      {autoApplyLine && (
        <p data-testid="auto-apply-line" className="text-sm text-navy/80">
          {autoApplyLine}
        </p>
      )}
    </form>
  );
}
