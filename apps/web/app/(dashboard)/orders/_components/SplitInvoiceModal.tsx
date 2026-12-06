"use client";

import * as React from "react";
import { plural, roundMoney, unitWords } from "@routeflow/pricing";
import { Modal, Button, useToast } from "@routeflow/ui/web";
import { previewSplitLineTotal, type SplitInvoiceLine } from "@/lib/split-invoice-line";
import { useCreatePartialInvoiceFromOrder, useInvoiceSettings } from "@/lib/api/invoices";
import { useCustomer } from "@/lib/api/customers";
import { calendarDateFromIso } from "@/lib/calendar-date";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { formatMoney } from "@/lib/format";
import { KEPT_DRAFT_TOAST, keptDraftInvoiceId } from "@/lib/kept-draft-invoice";
import { WriteButton } from "@/lib/read-only-gate";
import { addDaysIso, getDaysForTerms } from "@/lib/invoice-terms";
import { tenantTodayIso, useTenantTimeZone } from "@/lib/tenant-timezone";
import { PaymentTermsSelect } from "@/components/PaymentTermsSelect";

interface SplitInvoiceModalProps {
  isOpen: boolean;
  onClose: () => void;
  orderId: string;
  orderNumber: string | null;
  items: SplitInvoiceLine[];
  /** The order's customer: its default terms are the ones the server applies when none is posted. */
  customerId?: string | null;
  /** The order's business date; the server counts the terms from it (else from the business's today). */
  orderDate?: string | null;
  onCreated?: (invoiceId: string) => void;
}

const daysForTerms = (terms: string): number => getDaysForTerms(terms) ?? 30; // W-1487: one shared table

export function SplitInvoiceModal({
  isOpen,
  onClose,
  orderId,
  orderNumber,
  items,
  customerId,
  orderDate,
  onCreated,
}: SplitInvoiceModalProps) {
  const { toast } = useToast();
  const createPartial = useCreatePartialInvoiceFromOrder({ localErrorToast: true });

  // Per-row qty to invoice (defaults to remaining for each row).
  const [qtyById, setQtyById] = React.useState<Record<string, number>>({});
  // F04: rows whose typed quantity went past what is left (the box still clamps; the row says how much is left).
  const [overById, setOverById] = React.useState<Record<string, boolean>>({});
  // R-345 F6: the custom days box shows an error, so create waits (mobile parity).
  const [termsInvalid, setTermsInvalid] = React.useState(false);
  // W-1790: the server (createPartialFromOrder) applies the customer's default terms, else the business default
  // (resolveDefaultTermsFor), counted from the order's business date, else the business's today. The modal only DISPLAYS
  // that default and posts neither field unless the operator picks terms or types a date. Display only: no second rule.
  const zone = useTenantTimeZone(isOpen);
  const { data: customer } = useCustomer(isOpen && customerId ? customerId : "");
  const { data: invoiceSettings } = useInvoiceSettings();
  const serverTerms: string =
    customer?.defaultPaymentTerms || invoiceSettings?.defaultTerms || "Net 30";
  const anchor = orderDate ? calendarDateFromIso(orderDate) : tenantTodayIso(zone);
  const [pickedTerms, setPickedTerms] = React.useState<string | null>(null); // null = not changed
  const [typedDueDate, setTypedDueDate] = React.useState<string | null>(null);
  const terms = pickedTerms ?? serverTerms;
  const dueDate = typedDueDate ?? addDaysIso(anchor, daysForTerms(terms));
  const termsId = React.useId();
  const dueDateId = React.useId();
  const [send, setSend] = React.useState(false);

  // When items change (e.g. modal reopens after a previous split), reset defaults to remaining.
  React.useEffect(() => {
    if (!isOpen) return;
    const next: Record<string, number> = {};
    items.forEach((it) => {
      const remaining = Math.max(0, it.qty - it.invoicedQty);
      next[it.id] = remaining;
    });
    setQtyById(next);
    setOverById({});
    setPickedTerms(null);
    setTypedDueDate(null);
    setSend(false);
  }, [isOpen, items]);

  const billable = items.filter((it) => it.qty - it.invoicedQty > 0.001);
  const selectedTotal = roundMoney(
    billable.reduce((s, it) => s + previewSplitLineTotal(it, qtyById[it.id] ?? 0), 0),
  );

  const onTermsChange = (newTerms: string) => {
    setPickedTerms(newTerms);
    setTypedDueDate(null);
  };

  const submit = () => {
    if (termsInvalid) return; // R-345 F6: the custom days box shows an error
    const chosen = billable
      .map((it) => ({ orderItemId: it.id, qty: qtyById[it.id] ?? 0 }))
      .filter((row) => row.qty > 0);
    if (chosen.length === 0) {
      toast({ title: "Pick at least one item to invoice", variant: "error" });
      return;
    }
    createPartial.mutate(
      {
        orderId,
        items: chosen,
        // The Net-N pick is the structured label, NOT the long-form T&C text
        // (`terms`) — posting it there would overwrite the tenant's configured
        // Terms & Conditions block on this invoice.
        // Untouched: neither field, so the server's resolver decides. Changed: the label (none after a typed date) and
        // the date it shows, counted from the server's own anchor.
        ...(pickedTerms !== null || typedDueDate !== null
          ? { paymentTermsLabel: terms || undefined, dueDate }
          : {}),
        send,
      },
      {
        onSuccess: (invoice) => {
          toast({
            title: `Invoice ${invoice.invoiceNumber} created`,
            description: send ? "Marked as sent." : "Saved as draft.",
            variant: "success",
          });
          onCreated?.(invoice.id);
          onClose();
        },
        onError: (err: any) => {
          // Row 466: the split invoice was created and only the send failed. Open it, don't retry.
          const keptId = keptDraftInvoiceId(err);
          if (keptId) {
            toast({ ...KEPT_DRAFT_TOAST, variant: "warning" });
            onCreated?.(keptId);
            onClose();
            return;
          }
          toast({
            title: "Could not create invoice",
            description: genericToastCopy(
              err,
              "The invoice couldn't be created. Check the selected lines, then try again.",
            ),
            variant: "error",
          });
        },
      },
    );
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
            loading={createPartial.isPending}
            disabled={billable.length === 0 || termsInvalid}
            onClick={submit}
          >
            Create invoice
          </WriteButton>
        </>
      }
    >
      <div className="space-y-4">
        {billable.length === 0 ? (
          <p className="text-sm text-navy/70">
            All items on this order have already been invoiced.
          </p>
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
                  const remaining = it.qty - it.invoicedQty;
                  const q = qtyById[it.id] ?? 0;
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
                          aria-describedby={overById[it.id] ? leftId : undefined}
                          onChange={(e) => {
                            const v = Number(e.target.value);
                            setOverById((prev) => ({ ...prev, [it.id]: v > remaining }));
                            setQtyById((prev) => ({
                              ...prev,
                              [it.id]: Number.isNaN(v) ? 0 : Math.min(Math.max(0, v), remaining),
                            }));
                          }}
                          className="w-24 rounded border border-surface-border px-2 py-1 text-right text-base focus:outline-none sm:text-sm focus:ring-1 focus:ring-brand-500"
                        />
                        {overById[it.id] && (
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
              value={dueDate}
              onChange={(e) => {
                // A hand-typed due date supersedes the term that derived it —
                // posting "Net 30" beside a date that is not issue+30 is the
                // exact label/due-date disagreement this model eliminates.
                setPickedTerms("");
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
            onChange={(e) => setSend(e.target.checked)}
            className="h-4 w-4 accent-brand-500"
          />
          Send immediately (mark as sent)
        </label>

        <div className="flex items-center justify-between border-t border-surface-border pt-3 text-sm">
          <span className="text-navy/70">Invoice subtotal</span>
          <span className="text-base font-semibold text-navy">{formatMoney(selectedTotal)}</span>
        </div>
      </div>
    </Modal>
  );
}
