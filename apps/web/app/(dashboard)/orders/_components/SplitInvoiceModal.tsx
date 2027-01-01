"use client";

import * as React from "react";
import { plural, roundMoney, unitWords } from "@routeflow/pricing";
import { Modal, Button, useToast } from "@routeflow/ui/web";
import { previewSplitLineTotal, type SplitInvoiceLine } from "@/lib/split-invoice-line";
import { apiClient } from "@/lib/api-client";
import { splitKey, useCreatePartialInvoiceFromOrder } from "@/lib/api/invoices";
import { anotherOne, changedTry, targetKeys, useNoticeWait, type SavedTry } from "@/lib/create-key";
import { outcomeUnknown } from "@/lib/credit-note-error-copy";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { formatMoney } from "@/lib/format";
import { useKeepTyped } from "@/lib/hooks/useKeepTyped";
import { KEPT_DRAFT_TOAST, keptDraftInvoiceId } from "@/lib/kept-draft-invoice";
import { WriteButton } from "@/lib/read-only-gate";
import { SavedTryNotice } from "@/components/SavedTryNotice";
import { PaymentTermsSelect } from "@/components/PaymentTermsSelect";

interface SplitInvoiceModalProps {
  isOpen: boolean;
  onClose: () => void;
  orderId: string;
  orderNumber: string | null;
  items: SplitInvoiceLine[];
  onCreated?: (invoiceId: string) => void;
}

export function SplitInvoiceModal({
  isOpen,
  onClose,
  orderId,
  orderNumber,
  items,
  onCreated,
}: SplitInvoiceModalProps) {
  const { toast } = useToast();
  const createPartial = useCreatePartialInvoiceFromOrder({ localErrorToast: true });

  // Per-row qty to invoice as typed (defaults to remaining for each row).
  const [typedById, changeQty] = useKeepTyped<Record<string, number>>(
    isOpen,
    Object.fromEntries(items.map((it) => [it.id, Math.max(0, it.open)])),
  );
  // F04: never more than is left, whether too much was typed or less is left since; the row then says how much is left.
  const qtyOf = (it: SplitInvoiceLine) => Math.min(typedById[it.id] ?? 0, it.open);
  // R-345 F6: the custom days box shows an error, so create waits (mobile parity).
  const [termsInvalid, setTermsInvalid] = React.useState(false);
  // W-1790 (lead ruling): the web computes no default terms and no due date. "Customer's default terms" posts nothing and
  // the server applies its own rule (createPartialFromOrder: the customer's terms, else the business's, from the order's
  // date); picked terms post the label only and the server counts the date from them; a typed date posts the date only.
  const [terms, setTerms] = React.useState(""); // "" = the customer's default terms
  const [typedDueDate, setTypedDueDate] = React.useState("");
  const termsId = React.useId();
  const dueDateId = React.useId();
  const [send, setSend] = React.useState(false);
  // W-3715: what was sent, until its outcome is known or the person changes the form. The order is read again meanwhile
  // and has less left, so the same press must not turn into another, smaller split.
  const [sent, setSent] = React.useState<{
    dto: Parameters<typeof createPartial.mutate>[0];
    total: number;
  } | null>(null);
  const resend = targetKeys(splitKey(orderId)).peek() ? sent : null;
  const [firstTry, setFirstTry] = React.useState<SavedTry | null>(null);
  const { waiting, waitFor, pressed } = useNoticeWait(isOpen);
  const leftAtFirst = React.useRef(0); // pieces open when the first try was pressed

  React.useEffect(() => {
    if (!isOpen) return;
    setTerms("");
    setTypedDueDate("");
    setSend(false);
    setSent(null);
    setFirstTry(null);
  }, [isOpen]);

  const billable = items.filter((it) => it.open > 0.001);
  const left = billable.reduce((s, it) => s + it.open, 0);
  // True only once the button is active again and the order, read again, still has what the form asks for.
  const more =
    !waiting && !termsInvalid && left < leftAtFirst.current && billable.some((it) => qtyOf(it) > 0);
  const selectedTotal = roundMoney(
    billable.reduce((s, it) => s + previewSplitLineTotal(it, qtyOf(it)), 0),
  );

  const onTermsChange = (newTerms: string) => {
    setSent(null);
    setTerms(newTerms);
    setTypedDueDate("");
  };

  const submit = () => {
    if (termsInvalid) return; // R-345 F6: the custom days box shows an error
    const chosen = billable
      .map((it) => ({ orderItemId: it.id, qty: qtyOf(it) }))
      .filter((row) => row.qty > 0);
    if (chosen.length === 0 && !resend) {
      toast({ title: "Pick at least one item to invoice", variant: "error" });
      return;
    }
    const now = resend ?? {
      total: selectedTotal,
      dto: {
        orderId,
        items: chosen,
        // The Net-N pick is the structured label, NOT the long-form T&C text
        // (`terms`) — posting it there would overwrite the tenant's configured
        // Terms & Conditions block on this invoice.
        // A typed date posts the date only; picked terms post the label only (the server counts the date); the
        // customer's default posts neither, so the server's own rule decides.
        ...(typedDueDate ? { dueDate: typedDueDate } : terms ? { paymentTermsLabel: terms } : {}),
        send,
      },
    };
    if (!targetKeys(splitKey(orderId)).peek()) leftAtFirst.current = left;
    setSent(now);
    setFirstTry(null);
    createPartial.mutate(now.dto, {
      onSuccess: (invoice) => {
        const is = invoice.status === "DRAFT" ? "a draft" : invoice.status ? "issued" : "saved";
        toast({
          title: `Invoice ${invoice.invoiceNumber} ${invoice.replayed ? "was already saved" : "created"}`,
          description: invoice.replayed
            ? `It's ${is}${invoice.changedSince ? " and has changed since" : ""}.`
            : now.dto.send
              ? "Invoice issued. No email was sent."
              : "Saved as draft.",
          variant: "success",
        });
        onCreated?.(invoice.id);
        onClose();
      },
      onError: async (err: any) => {
        // Row 466: the split invoice was created and only the send failed. Open it, don't retry.
        const keptId = keptDraftInvoiceId(err);
        if (keptId) {
          toast({ ...KEPT_DRAFT_TOAST, variant: "warning" });
          onCreated?.(keptId);
          onClose();
          return;
        }
        const first = await waitFor(
          changedTry(
            err,
            now.total,
            (id) => ({ href: `/invoices/${id}`, text: "Open the saved invoice" }),
            async (id) => Number((await apiClient.get(`/invoices/${id}`)).data.subtotal),
          ),
        );
        if (first) return setFirstTry(first);
        // Nothing was saved and the order has changed: the next press sends what the form shows now.
        if (err?.response?.status === 400) setSent(null);
        if (outcomeUnknown(err)) return; // the hook says it, also when this window is gone
        toast({
          title: "Could not create invoice",
          description: genericToastCopy(
            err,
            "The invoice couldn't be created. Check the selected lines, then try again.",
          ),
          variant: "error",
        });
      },
    });
  };

  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Split into invoice"
      description={`Order ${orderNumber ?? orderId.slice(0, 8)} — choose what to bill on this invoice.`}
      className="max-w-2xl"
      footer={
        <>
          <Button variant="secondary" type="button" onClick={onClose}>
            Cancel
          </Button>
          <WriteButton
            type="button"
            loading={createPartial.isPending || waiting}
            disabled={(billable.length === 0 && !resend) || termsInvalid}
            onClick={(e) => {
              pressed.current = e.currentTarget;
              submit();
            }}
          >
            Create invoice
          </WriteButton>
        </>
      }
    >
      <div className="space-y-4">
        {firstTry && (
          <SavedTryNotice
            saved={{
              ...firstTry,
              text: firstTry.text + (more ? anotherOne("Create invoice") : ""),
            }}
          />
        )}
        {resend && !createPartial.isPending && (
          <p role="status" className="text-sm text-amber-800">
            {`Create invoice sends your first try again as it was: ${formatMoney(resend.total)}. It can't be saved twice.`}
          </p>
        )}
        {billable.length === 0 ? (
          !resend && (
            <p className="text-sm text-navy/70">
              All items on this order have already been invoiced.
            </p>
          )
        ) : (
          <div className="overflow-x-auto rounded-md border border-surface-border">
            <table className="w-full min-w-[420px] text-sm">
              <thead className="bg-surface-raised text-xs uppercase text-navy/70">
                <tr>
                  <th className="px-3 py-2 text-left">Product</th>
                  <th className="px-3 py-2 text-right">Remaining</th>
                  <th className="px-3 py-2 text-right">Qty to invoice</th>
                  <th className="px-3 py-2 text-right">Line total</th>
                </tr>
              </thead>
              <tbody>
                {billable.map((it) => {
                  const remaining = it.open;
                  const q = qtyOf(it);
                  const over = (typedById[it.id] ?? 0) > remaining;
                  const leftId = `split-left-${it.id}`;
                  return (
                    <tr key={it.id} className="border-t border-surface-border">
                      <td className="px-3 py-2 text-navy">{it.productName}</td>
                      <td className="px-3 py-2 text-right text-navy/70">
                        {remaining}{" "}
                        {/* F01: a box-split line counts PIECES (3 cases of 12 = 36), so its unit is the piece word, never the case unit. */}
                        {it.boxes != null ? unitWords().baseShortFor(remaining) : (it.unit ?? "")}
                      </td>
                      <td className="px-3 py-2 text-right">
                        <input
                          type="number"
                          min={0}
                          max={remaining}
                          step="any"
                          value={q}
                          aria-describedby={over ? leftId : undefined}
                          onChange={(e) => {
                            const v = Number(e.target.value);
                            setSent(null);
                            changeQty({ [it.id]: Number.isNaN(v) ? 0 : Math.max(0, v) });
                          }}
                          className="w-24 rounded border border-surface-border px-2 py-1 text-right text-base focus:outline-none sm:text-sm focus:ring-1 focus:ring-brand-500"
                        />
                        {over && (
                          <p id={leftId} role="status" className="mt-1 text-xs text-amber-700">
                            {`Only ${remaining} ${
                              it.boxes != null
                                ? unitWords().baseShortFor(remaining)
                                : plural(it.unit ?? "", remaining)
                            } left to invoice`.replace("  ", " ")}
                          </p>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right font-medium text-navy">
                        {formatMoney(previewSplitLineTotal(it, q))}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label htmlFor={termsId} className="mb-1 block text-xs font-medium text-navy">
              Terms
            </label>
            <PaymentTermsSelect
              id={termsId}
              value={terms}
              // Round 4: a typed date saves no terms, so the empty choice names it, not the customer's default.
              emptyLabel={typedDueDate ? "Set by due date" : "Customer's default terms"}
              onChange={onTermsChange}
              onInvalidChange={setTermsInvalid}
              className="w-full rounded border border-surface-border px-3 py-2 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
            />
          </div>
          <div>
            <label htmlFor={dueDateId} className="mb-1 block text-xs font-medium text-navy">
              Due date
            </label>
            <input
              id={dueDateId}
              type="date"
              value={typedDueDate}
              onChange={(e) => {
                // A typed due date replaces the terms: it posts no label ("Set by due date").
                setSent(null);
                setTerms("");
                setTypedDueDate(e.target.value);
              }}
              className="w-full rounded border border-surface-border px-3 py-2 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
            />
          </div>
        </div>

        <label className="flex items-center gap-2 text-sm text-navy">
          <input
            type="checkbox"
            checked={send}
            onChange={(e) => {
              setSent(null);
              setSend(e.target.checked);
            }}
            className="h-4 w-4 accent-brand-500"
          />
          Issue it now (no email)
        </label>

        <div className="flex items-center justify-between border-t border-surface-border pt-3 text-sm">
          <span className="text-navy/70">Invoice subtotal</span>
          <span className="text-base font-semibold text-navy">
            {formatMoney(resend?.total ?? selectedTotal)}
          </span>
        </div>
      </div>
    </Modal>
  );
}
