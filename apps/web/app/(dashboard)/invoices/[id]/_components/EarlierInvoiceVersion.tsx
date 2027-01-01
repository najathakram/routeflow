"use client";

import {
  displayProductName,
  type InvoiceRevisionEntry,
  type InvoiceRevisionFigures,
  type InvoiceRevisionLine,
} from "@routeflow/types";
import { addressText, invoiceLineQtyText } from "@routeflow/pricing";
import { Button, Modal, TAP_TARGET } from "@routeflow/ui/web";
import { LineNote } from "@/components/LineNote";
import { useInvoice } from "@/lib/api/invoices";
import { useProductsByIds } from "@/lib/api/products";
import { fmt, fmtCalendarDate } from "@/lib/formatting";
import { PRINT_SHEET_CLASS, usePrintOnlySheet } from "@/lib/print-sheet";

export interface InvoiceVersion {
  figures: InvoiceRevisionFigures;
  /** Which version, and the save it comes from. Never "now": a terms or draft edit leaves no revision. */
  saved: string;
  /** The customer and addresses of that day; absent on a version saved before W-3914. */
  billedTo?: InvoiceRevisionEntry["billedTo"];
  opener: HTMLElement;
}

/** W-3738: one stored version of an invoice, to read and print. Every amount is the stored one; nothing is worked out. */
export function EarlierInvoiceVersion({
  invoiceId,
  version: { figures: f, saved, billedTo, opener },
  onClose,
}: {
  invoiceId: string;
  version: InvoiceVersion;
  onClose: () => void;
}) {
  const { data: invoice } = useInvoice(invoiceId);
  const unnamed = f.lines.flatMap((l) => (l.description || !l.productId ? [] : [l.productId]));
  const products = useProductsByIds(unnamed);
  usePrintOnlySheet(true);
  const nameOf = (l: InvoiceRevisionLine) => {
    if (l.description) return l.description;
    const product = products.data.find((p) => p.id === l.productId);
    if (product) return displayProductName(product);
    return l.productId && (products.isLoading || products.isError)
      ? "Name not loaded"
      : "Product removed";
  };
  const nameNow = invoice?.customer?.businessName;
  const billTo = addressText(billedTo?.billTo);
  const shipTo = addressText(billedTo?.shipTo);
  const facts: Array<[string, string | null]> = [
    ["Discount", f.discount ? fmt(-f.discount) : null],
    ["Shipping", f.shippingFee ? fmt(f.shippingFee) : null],
    // The stored tax holds any deposit or excise too; the split is not kept.
    ["Tax and charges", f.taxAmount ? fmt(f.taxAmount) : null],
    ["Total", fmt(f.total)],
    ["Paid at the time", f.paid == null ? null : fmt(f.paid)],
    ["Due", f.dueDate && fmtCalendarDate(f.dueDate)],
    ["Payment terms", f.paymentTermsLabel],
    ["Terms", f.terms],
    ["Notes", f.notes],
  ];

  return (
    <Modal
      open
      onClose={onClose}
      title={`Saved version of invoice ${invoice?.invoiceNumber ?? ""}`}
      className={PRINT_SHEET_CLASS}
      closeClassName={TAP_TARGET}
      // focus goes back to the "Open" that opened it
      onCloseAutoFocus={(e) => {
        e.preventDefault();
        opener.focus();
      }}
      footer={
        <Button type="button" className="min-h-[44px] print:hidden" onClick={() => window.print()}>
          Print
        </Button>
      }
    >
      <div className="space-y-3 print:text-black">
        <p className="hidden font-semibold print:block">
          A saved earlier version, not the invoice itself
        </p>
        {invoice?.status === "VOID" && <p className="font-semibold">This invoice is Void</p>}
        <p>{saved}</p>
        {billedTo ? (
          <div className="break-words">
            {billedTo.name && <p className="font-medium">{billedTo.name}</p>}
            {billTo && <p>Bill to: {billTo}</p>}
            {shipTo && shipTo !== billTo && <p>Ship to: {shipTo}</p>}
            {!billTo && !shipTo && <p>No address on this invoice that day.</p>}
            {nameNow && nameNow !== billedTo.name && <p>Customer now: {nameNow}</p>}
          </div>
        ) : (
          <p>
            Customer now: {nameNow ?? "—"}
            <span className="block">Addresses are not kept with earlier versions.</span>
          </p>
        )}
        <ul className="divide-y divide-surface-border border-y border-surface-border">
          {f.lines.map((l) => (
            <li key={l.id} className="flex break-inside-avoid justify-between gap-3 py-2">
              <div className="min-w-0 break-words">
                <span className="font-medium">{nameOf(l)}</span>
                <span className="block text-xs">
                  {invoiceLineQtyText(l)} × {fmt(l.unitPrice)}
                  {l.boxes != null || l.pieces != null ? " per box" : ""}
                </span>
                {l.discount ? (
                  <span className="block text-xs">Discount {fmt(-l.discount)}</span>
                ) : null}
                {l.notes && <LineNote note={l.notes} className="text-xs" />}
              </div>
              <span className="tabular-nums">{fmt(l.subtotal)}</span>
            </li>
          ))}
        </ul>
        <dl className="space-y-1">
          {facts.map(
            ([label, text]) =>
              text && (
                <div
                  key={label}
                  className={`flex justify-between gap-6 ${label === "Total" ? "font-semibold" : ""}`}
                >
                  <dt className="shrink-0">{label}</dt>
                  <dd className="min-w-0 whitespace-pre-line break-words tabular-nums">{text}</dd>
                </div>
              ),
          )}
        </dl>
      </div>
    </Modal>
  );
}
