"use client";

// ─── "Just an amount": today's credit note form, moved out of credit-notes/page.tsx (B1660 PR-3b) ──────────────────
//
// The invoice picker, "split per invoice line", amount, reason and expires are the old CreateCreditNoteModal's body as it
// was; the customer picker and the Modal now belong to CreditMemoForm. What is new: the confirm step ("Give Acme $708.00
// credit?"), which adds "This is more than Acme owes" above the open balance. It posts today's POST /credit-notes.
import * as React from "react";
import { ShieldCheck } from "lucide-react";
import { Button, cn, badgeStatusLabel, useToast } from "@routeflow/ui/web";
import { useCreateCreditNote } from "@/lib/api/credit-notes";
import { creditNoteErrorCopy } from "@/lib/credit-note-error-copy";
import { memoPlanGateLine } from "./memo-plan-gate";
import { useInvoices, useInvoice } from "@/lib/api/invoices";
import { fmt } from "@/lib/formatting";

interface CreateFormState {
  invoiceId: string;
  amount: string;
  reason: string;
  /** P5-13: optional — after this date the credit is excluded from the wallet
   *  and can never be applied. */
  expiresAt: string;
}

const EMPTY_FORM: CreateFormState = { invoiceId: "", amount: "", reason: "", expiresAt: "" };

/** Hidden from the invoice picker. Everything else — including a fully-PAID invoice —
 *  stays selectable; the service's cumulative per-invoice credit cap (enforced on
 *  apply, not here) is what prevents over-crediting. */
const HIDDEN_INVOICE_STATUSES = new Set(["VOID", "WRITTEN_OFF"]);

export function CreditAmountPane({
  customer,
  onCancel,
  onCreated,
}: {
  customer: { id: string; businessName: string; openBalance?: number };
  onCancel: () => void;
  onCreated: (creditNoteId: string) => void;
}) {
  const { toast } = useToast();
  const createCreditNote = useCreateCreditNote({ localErrorToast: true }); // a refusal is said in the pane, not in a toast
  const [form, setForm] = React.useState<CreateFormState>(EMPTY_FORM);
  const [errors, setErrors] = React.useState<Partial<Record<keyof CreateFormState, string>>>({});
  const [confirming, setConfirming] = React.useState(false);
  const [refusal, setRefusal] = React.useState("");
  // Line linkage: which invoice lines this credit applies to (drives the regulated
  // ledger reversal). Keyed by invoiceItemId. Empty selection => lump-sum credit.
  const [lineSel, setLineSel] = React.useState<Record<string, boolean>>({});
  const [lineAmt, setLineAmt] = React.useState<Record<string, string>>({});

  // Server-side customerId filter (ListInvoicesDto supports it) instead of fetching
  // the newest 100 invoices tenant-wide and filtering client-side — that could leave
  // a customer's own invoices entirely off the list. No status restriction beyond
  // VOID/WRITTEN_OFF: a fully-paid invoice must stay selectable.
  const { data: invoicesData } = useInvoices({ customerId: customer.id, limit: 100 });
  const invoices = React.useMemo(
    () => (invoicesData?.data ?? []).filter((inv) => !HIDDEN_INVOICE_STATUSES.has(inv.status)),
    [invoicesData],
  );

  // The selected invoice's lines (for the line picker).
  const { data: invoiceDetail } = useInvoice(form.invoiceId);
  const invoiceItems = React.useMemo(
    () => (form.invoiceId ? (invoiceDetail?.items ?? []) : []),
    [invoiceDetail, form.invoiceId],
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
  }, [form.invoiceId, invoiceItems.length]);

  function validate() {
    const e: Partial<Record<keyof CreateFormState, string>> = {};
    if (hasLineSelection) {
      for (const it of selectedLines) {
        const a = parseFloat(lineAmt[it.id] ?? "");
        if (isNaN(a) || a <= 0) {
          e.amount = "Each selected line needs an amount greater than 0.";
          break;
        }
        if (a > Number(it.subtotal ?? 0) + 0.001) {
          e.amount = "A line credit can't exceed its line total.";
          break;
        }
      }
    } else {
      const amt = parseFloat(form.amount);
      if (!form.amount || isNaN(amt) || amt <= 0) e.amount = "Enter an amount greater than 0.";
    }
    if (!form.reason.trim()) e.reason = "Reason is required.";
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
    if (Object.keys(errs).length === 0) setConfirming(true);
  }

  function handleGive() {
    setRefusal("");
    createCreditNote.mutate(
      {
        customerId: customer.id,
        invoiceId: form.invoiceId || undefined,
        amount,
        items: hasLineSelection
          ? selectedLines.map((it) => ({
              invoiceItemId: it.id,
              amount: Number((parseFloat(lineAmt[it.id] ?? "0") || 0).toFixed(2)),
            }))
          : undefined,
        reason: form.reason.trim(),
        // issueDate/notes are deliberately NOT sent: they have no CreditNote columns and
        // the server only tolerates them so in-flight old bundles don't 400. Sending them
        // from new code would keep that deprecation alive forever.
        expiresAt: form.expiresAt ? new Date(form.expiresAt).toISOString() : undefined,
      },
      {
        onSuccess: (cn) => {
          toast({
            title: "Credit memo created",
            description: cn.creditNoteNumber,
            variant: "success",
          });
          onCreated(cn.id);
        },
        onError: (err) => {
          setConfirming(false);
          setRefusal(
            memoPlanGateLine(err) ??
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
        <p className="text-base font-semibold text-navy">
          {`Give ${customer.businessName} ${fmt(amount)} credit?`}
        </p>
        {owed !== undefined && amount > owed && (
          <p className="text-sm text-navy/80">
            {`This is more than ${customer.businessName} owes (${fmt(owed)}).`}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button
            variant="secondary"
            onClick={() => setConfirming(false)}
            disabled={createCreditNote.isPending}
          >
            Back
          </Button>
          <Button onClick={handleGive} loading={createCreditNote.isPending}>
            Give credit
          </Button>
        </div>
      </div>
    );
  }

  return (
    <form onSubmit={handleContinue} noValidate className="space-y-4">
      {/* Invoice (optional) — server-filtered by customerId, any non-VOID/WRITTEN_OFF
          status selectable (including PAID); the per-invoice credit cap is enforced
          server-side when the credit is applied, not gated here. */}
      <div>
        <label className="mb-1.5 block text-sm font-medium text-navy/80">
          Invoice # <span className="text-navy/70">(optional)</span>
        </label>
        <select
          value={form.invoiceId}
          onChange={(e) => setForm((f) => ({ ...f, invoiceId: e.target.value }))}
          className={cn(inputCls(), "disabled:opacity-50")}
        >
          <option value="">None</option>
          {invoices.map((inv) => (
            <option key={inv.id} value={inv.id}>
              {inv.invoiceNumber} · {badgeStatusLabel(inv.status)}
            </option>
          ))}
        </select>
      </div>

      {/* Line picker — attribute the credit to specific invoice lines. Selecting a
          regulated line reverses its category tax in the regulated ledger. */}
      {form.invoiceId && invoiceItems.length > 0 && (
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
                      value={lineAmt[it.id] ?? ""}
                      onChange={(e) => setLineAmt((a) => ({ ...a, [it.id]: e.target.value }))}
                      className="h-8 w-full rounded-md border border-surface-border bg-white pl-5 pr-2 text-right text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500 disabled:opacity-50"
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
        <label className="mb-1.5 block text-sm font-medium text-navy/80">Amount ($)</label>
        {hasLineSelection ? (
          <div className="flex h-10 w-full items-center justify-between rounded-lg border border-surface-border bg-surface-raised px-3 text-sm">
            <span className="text-navy/60">
              Sum of {selectedLines.length} selected line{selectedLines.length === 1 ? "" : "s"}
            </span>
            <span className="money font-semibold text-navy">{fmt(linesTotal)}</span>
          </div>
        ) : (
          <input
            type="number"
            step="0.01"
            min="0.01"
            placeholder="0.00"
            value={form.amount}
            onChange={(e) => setForm((f) => ({ ...f, amount: e.target.value }))}
            className={inputCls(errors.amount)}
          />
        )}
        {errors.amount && <p className="mt-1 text-xs text-danger">{errors.amount}</p>}
      </div>

      {/* Reason */}
      <div>
        <label className="mb-1.5 block text-sm font-medium text-navy/80">Why?</label>
        <textarea
          rows={3}
          placeholder="Reason for credit…"
          value={form.reason}
          onChange={(e) => setForm((f) => ({ ...f, reason: e.target.value }))}
          className={cn(
            "w-full resize-none rounded-lg border bg-white px-3 py-2 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500",
            errors.reason ? "border-danger" : "border-surface-border",
          )}
        />
        {errors.reason && <p className="mt-1 text-xs text-danger">{errors.reason}</p>}
      </div>

      {/* Expires (optional) */}
      <div>
        <label className="mb-1.5 block text-sm font-medium text-navy/80">
          Expires <span className="text-navy/70">(optional)</span>
        </label>
        <input
          type="date"
          min={new Date(Date.now() + 86400000).toISOString().slice(0, 10)}
          value={form.expiresAt}
          onChange={(e) => setForm((f) => ({ ...f, expiresAt: e.target.value }))}
          className={inputCls(errors.expiresAt)}
        />
        {errors.expiresAt && <p className="mt-1 text-xs text-danger">{errors.expiresAt}</p>}
        <p className="mt-1 text-xs text-navy/60">
          After this date the credit is excluded from the wallet and can no longer be applied.
        </p>
      </div>

      {refusal && (
        <p role="alert" className="text-sm text-danger">
          {refusal}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit">Continue</Button>
      </div>
    </form>
  );
}
