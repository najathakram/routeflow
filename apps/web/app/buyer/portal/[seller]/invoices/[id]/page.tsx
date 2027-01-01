"use client";

import { invoiceItemDisplayLines, showPerPieceColumn } from "@/lib/invoice-item-display-lines";
import { invoiceLineSections } from "@/lib/invoice-line-sections";
import * as React from "react";
import { useParams, useRouter } from "next/navigation";
import {
  ArrowLeft,
  FileText,
  DollarSign,
  Download,
  Loader2,
  AlertTriangle,
  CheckCircle2,
  Clock,
  CreditCard,
} from "lucide-react";
import { Badge, useToast } from "@routeflow/ui/web";
import {
  basePriceText,
  baseUnitSuffix,
  formatPerBaseUnitPrice,
  invoiceLineQtyText,
  resolveConfirmedAmounts,
} from "@routeflow/pricing";
import { ComponentSubLines } from "@/components/ComponentSubLines";
import { isOpenInvoiceStatus } from "@/lib/open-invoice-status";
import { useBuyerAuth } from "@/lib/buyer-auth-context";
import { useBuyerInvoice } from "@/lib/api/buyer";
import { buyerApiClient } from "@/lib/buyer-api-client";
import { fetchPdfBlob } from "@/lib/fetch-pdf-blob";
import { paymentRowBadge } from "@/lib/check-badge";
import { invoiceStatusVariant } from "@/lib/buyer-invoice-status";
import { fmtCalendarDate, fmtPaymentDay } from "@/lib/formatting";
import { paymentMethodLabel } from "@/lib/payment-methods";
import { MovedToCredit } from "@/components/MovedToCredit";
import { isPaymentTermsText } from "@/lib/invoice-sale-terms";
import { InvoiceAccountRows } from "@/components/InvoiceAccountRows";
import { InvoiceRevisionMarks } from "@/components/InvoiceRevisionMarks";
import { InvoiceDisplayRows, displayQtyText } from "@/components/InvoiceDisplayRows";
import { LineNote } from "@/components/LineNote";

function fmt(n: number) {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(n);
}

/**
 * `msrp` was snapshotted onto InvoiceItem (apps/api/src/invoices) after
 * `BuyerInvoiceDetail.items` (lib/api/buyer.ts) was typed — that file isn't
 * part of this package's file set, so read it via a narrow cast rather than
 * widening that shared interface here (same pattern as `creditNoteOf` in
 * app/(dashboard)/invoices/[id]/page.tsx).
 */
function itemMsrp(item: { id: string }): number | null {
  const v = (item as unknown as { msrp?: number | string | null }).msrp;
  return v != null ? Number(v) : null;
}

/**
 * `paymentTermsLabel` (the structured "Net 30"-style label, persisted so it can
 * never disagree with `dueDate`) was added to `Invoice` after `BuyerInvoiceDetail`
 * (lib/api/buyer.ts) was typed — that file isn't part of this package's file set,
 * so read it via a narrow cast rather than widening that shared interface here
 * (same pattern as `itemMsrp` above). Null/undefined (historical invoices) → null.
 */
function invoicePaymentTermsLabel(invoice: { id: string }): string | null {
  const v = (invoice as unknown as { paymentTermsLabel?: string | null }).paymentTermsLabel;
  return v ?? null;
}

/**
 * WP-D deposit schedule (`depositPercent`/`depositDueDate`/`depositAmount`) —
 * `depositAmount` is server-computed at read time from the CURRENT total, never
 * stored. Same narrow-cast pattern as `itemMsrp`/`invoicePaymentTermsLabel`
 * above: `BuyerInvoiceDetail` (lib/api/buyer.ts) isn't part of this package's
 * file set, so these fields are read off the payload without widening that
 * shared type. `depositPercent == null` means the invoice has no deposit
 * schedule — callers must render nothing in that case.
 */
function invoiceDepositFields(invoice: {
  id: string;
}): { depositPercent: number; depositDueDate: string | null; depositAmount: number } | null {
  const v = invoice as unknown as {
    depositPercent?: number | string | null;
    depositDueDate?: string | null;
    depositAmount?: number | string | null;
  };
  if (v.depositPercent == null) return null;
  return {
    depositPercent: Number(v.depositPercent),
    depositDueDate: v.depositDueDate ?? null,
    depositAmount: Number(v.depositAmount ?? 0),
  };
}

// Payable = the open statuses (isOpenInvoiceStatus), the ones the payments API will allocate against
// (`OPEN_STATUSES` in apps/api/src/payment-requests/payment-requests.service.ts). The buyer invoice list
// also returns PAID/VOID/WRITTEN_OFF, which owe nothing.

export default function BuyerInvoiceDetailPage() {
  const params = useParams();
  const router = useRouter();
  const { isLoading: authLoading } = useBuyerAuth();
  const sellerSlug = params.seller as string;
  const invoiceId = params.id as string;

  const { data: invoice, isLoading, isError } = useBuyerInvoice(invoiceId);
  const { toast } = useToast();
  const [pdfDownloading, setPdfDownloading] = React.useState(false);

  /**
   * Download the invoice PDF via auth-fetched blob.
   *
   * `invoice.pdfUrl` from the API may be either a presigned R2 URL (no auth
   * needed) or a local-storage `https://api…/api/v1/uploads/...` URL behind
   * the JWT-protected uploads endpoint. A plain `<a href={pdfUrl}>` strips
   * the buyer's Bearer token because top-level navigation doesn't carry
   * `localStorage`-held credentials, returning 401 in production.
   *
   * `fetchPdfBlob` picks the right transport: same-origin → buyerApiClient
   * (auto-attaches JWT); external presigned URL → bare axios.
   */
  async function handleDownloadPdf() {
    if (!invoice?.pdfUrl) return;
    setPdfDownloading(true);
    try {
      const blob = await fetchPdfBlob(invoice.pdfUrl, buyerApiClient);
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = `${invoice.invoiceNumber || invoice.id}.pdf`;
      a.rel = "noopener noreferrer";
      document.body.appendChild(a);
      a.click();
      a.remove();
      // Revoke after the browser has had a chance to start the download.
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
    } catch (err) {
      const status = (err as { response?: { status?: number } })?.response?.status;
      toast({
        title: "Couldn't download PDF",
        description:
          status === 401 ? "Please refresh the page and try again." : "Try again in a moment.",
        variant: "error",
      });
    } finally {
      setPdfDownloading(false);
    }
  }

  if (authLoading || isLoading) {
    return (
      <div className="flex items-center justify-center py-16">
        <Loader2 className="h-8 w-8 animate-spin text-buyer-500" />
      </div>
    );
  }

  if (isError || !invoice) {
    return (
      <div className="p-6">
        <div className="rounded-lg bg-danger-bg px-4 py-3 text-sm text-danger flex items-center gap-2">
          <AlertTriangle className="h-4 w-4" /> Failed to load invoice.
        </div>
      </div>
    );
  }

  // B421: this used `status !== "VOID"` (so an unconfirmed DRAFT row also
  // counted) AND summed every method (so a CREDIT_NOTE/ADVANCE application
  // counted as cash) — TWO bugs the brief called out for this surface
  // specifically. Prefer the server's own confirmed-basis fields (findOne
  // has always returned them; only this page's type/usage was stale) via the
  // shared resolveConfirmedAmounts, falling back to a correct CONFIRMED
  // (status === "PAID") split only when the server fields are absent.
  const {
    cash: totalPaid,
    creditApplied,
    advanceApplied,
  } = resolveConfirmedAmounts(
    {
      totalPaid: invoice.paidAmount,
      creditApplied: invoice.creditApplied,
      advanceApplied: invoice.advanceApplied,
    },
    invoice.payments ?? [],
  );
  const balanceDue =
    invoice.balanceDue != null
      ? Number(invoice.balanceDue)
      : Math.max(0, Number(invoice.total) - totalPaid - creditApplied - advanceApplied);
  const paymentTermsLabel = invoicePaymentTermsLabel(invoice);
  // Row 401: a counter sale paid at the till shows no due date or payment terms (the seller's CQ-26 rule); a real
  // long-form T&C text stays, one that is only the payment terms goes with them.
  const showTerms = invoice.paidAtSale !== true;
  const termsText =
    invoice.terms && !(!showTerms && isPaymentTermsText(invoice.terms, paymentTermsLabel))
      ? invoice.terms
      : null;
  const deposit = invoiceDepositFields(invoice);

  const showPerPiece = showPerPieceColumn(invoice?.items, { hide: invoice?.hidePerPiece === true });

  // SA-1228 D5: the account rows the server built, printed as given; no staff tap. W-3739: top right or bottom left.
  const account = invoice.accountBlock?.length ? (
    <div
      className={`mb-6 rounded-xl border border-surface-border bg-white p-4 md:max-w-sm ${
        invoice.accountPlace === "bottom" ? "md:mr-auto" : "md:ml-auto"
      }`}
    >
      <InvoiceAccountRows rows={invoice.accountBlock} className="" />
    </div>
  ) : null;

  return (
    <div className="p-6 max-w-4xl">
      <button
        onClick={() => router.push(`/buyer/portal/${sellerSlug}/invoices`)}
        className="mb-4 flex items-center gap-1.5 text-sm text-navy/70 hover:text-navy transition-colors"
      >
        <ArrowLeft className="h-4 w-4" /> Back to Invoices
      </button>

      {/* Header */}
      <div className="flex items-start justify-between mb-6">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-bold text-navy">{invoice.invoiceNumber}</h1>
            <InvoiceRevisionMarks revisedAt={invoice.revisedAt} overpaidBy={invoice.overpaidBy} />
          </div>
          <p className="text-sm text-navy/70 mt-1">
            Issued {fmtCalendarDate(invoice.issueDate)}
            {showTerms ? ` · Due ${fmtCalendarDate(invoice.dueDate)}` : ""}
            {showTerms && paymentTermsLabel ? ` · Terms: ${paymentTermsLabel}` : ""}
          </p>
        </div>
        <div className="flex items-center gap-3">
          <Badge variant={invoiceStatusVariant(invoice.status)}>
            {invoice.status.replace(/_/g, " ")}
          </Badge>
          {isOpenInvoiceStatus(invoice.status) && balanceDue > 0.001 && (
            <button
              type="button"
              onClick={() =>
                router.push(
                  `/buyer/portal/${sellerSlug}/payments?amount=${encodeURIComponent(
                    balanceDue.toFixed(2),
                  )}&invoiceId=${encodeURIComponent(invoiceId)}`,
                )
              }
              className="flex items-center gap-1.5 whitespace-nowrap rounded-lg bg-buyer-500 px-3 py-2 text-sm font-medium text-white transition-colors hover:bg-buyer-600"
            >
              <CreditCard className="h-4 w-4" />
              Pay {fmt(balanceDue)}
            </button>
          )}
          {invoice.pdfUrl && (
            <button
              type="button"
              onClick={() => void handleDownloadPdf()}
              disabled={pdfDownloading}
              className="flex items-center gap-1.5 rounded-lg border border-surface-border bg-white px-3 py-2 text-sm font-medium text-navy transition-colors hover:bg-surface-raised disabled:cursor-not-allowed disabled:opacity-60"
            >
              {pdfDownloading ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Download className="h-4 w-4" />
              )}
              PDF
            </button>
          )}
        </div>
      </div>

      {/* Deposit schedule — only when the invoice carries one (WP-D). */}
      {deposit && showTerms && (
        <div className="mb-6 flex items-center gap-2 rounded-xl border border-buyer-200 bg-buyer-50 px-4 py-3 text-sm font-medium text-buyer-700">
          <Clock className="h-4 w-4 shrink-0" />
          <span>
            Deposit due {fmtCalendarDate(deposit.depositDueDate)}: {fmt(deposit.depositAmount)}
            {" · "}Remainder due {fmtCalendarDate(invoice.dueDate)}
          </span>
        </div>
      )}

      {/* Summary cards */}
      <div
        data-testid="invoice-summary-tiles"
        className="grid grid-cols-2 gap-3 md:grid-cols-4 md:gap-4 mb-6"
      >
        {[
          {
            key: "subtotal",
            label: "Subtotal",
            value: fmt(Number(invoice.subtotal)),
            icon: FileText,
          },
          {
            key: "tax",
            label: "Tax",
            value: fmt(Number(invoice.regularTaxAmount ?? invoice.taxAmount)),
            icon: FileText,
          },
          // Row 398: the deposit / excise is its own named charge (an older server sends none: nothing here)
          ...(invoice.chargeLines ?? []).map((c) => ({
            key: `charge-${c.key}`,
            label: c.label,
            value: fmt(Number(c.amount)),
            icon: FileText,
          })),
          ...(Number(invoice.discount) > 0
            ? [
                {
                  key: "discount",
                  label: "Discount",
                  value: `-${fmt(Number(invoice.discount))}`,
                  icon: FileText,
                },
              ]
            : []),
          ...(Number(invoice.shippingFee) > 0
            ? [
                {
                  key: "shipping",
                  label: "Shipping",
                  value: fmt(Number(invoice.shippingFee)),
                  icon: FileText,
                },
              ]
            : []),
          { key: "total", label: "Total", value: fmt(Number(invoice.total)), icon: DollarSign },
          {
            key: "balance",
            label: "Balance due",
            value: fmt(balanceDue),
            icon: balanceDue > 0 ? Clock : CheckCircle2,
          },
        ].map((card) => (
          <div
            key={card.key}
            className="min-w-0 rounded-xl border border-surface-border bg-white p-3 sm:p-4"
          >
            <div className="flex items-center gap-2 text-xs text-navy/70 mb-1">
              <card.icon className="h-3.5 w-3.5" />
              {card.label}
            </div>
            <p
              data-testid={`invoice-tile-${card.key}`}
              className="whitespace-nowrap text-sm font-bold tabular-nums text-navy sm:text-base lg:text-lg"
            >
              {card.value}
            </p>
          </div>
        ))}
      </div>

      {invoice.accountPlace !== "bottom" ? account : null}

      {/* Line items */}
      <div className="rounded-xl border border-surface-border bg-white overflow-hidden mb-6">
        <div className="border-b border-surface-border bg-surface-raised px-4 py-3">
          <h2 className="text-sm font-semibold text-navy">Items ({invoice.items?.length ?? 0})</h2>
        </div>
        {/* B1150: below `sm` each line is a stacked card (display:block rows, labelled
            cells via data-label) so no money column is ever pushed off a phone; from `sm`
            up it is the ordinary table. One DOM, no duplicated markup. */}
        <table className="block w-full sm:table">
          <thead className="hidden sm:table-header-group">
            <tr className="border-b border-surface-border text-xs text-navy/70 uppercase tracking-wider">
              <th className="px-4 py-2.5 text-left">Description</th>
              <th className="px-4 py-2.5 text-right w-20">Qty</th>
              <th className="px-4 py-2.5 text-right w-28">Unit price</th>
              {showPerPiece && <th className="px-4 py-2.5 text-right w-28">Per piece</th>}
              <th className="px-4 py-2.5 text-right w-28">Subtotal</th>
            </tr>
          </thead>
          <tbody className="block divide-y divide-surface-border sm:table-row-group">
            {(
              invoiceLineSections(invoice.items ?? [], invoice.lineGrouping) ??
              (invoice.items ?? []).map((item) => ({ kind: "item" as const, item }))
            ).map((row, rowIndex) => {
              // W-1485 R8: a grouped invoice prints a category heading before each section; null grouping = no heading rows.
              if (row.kind === "heading") {
                return (
                  <tr
                    key={`section-${rowIndex}-${row.label}`}
                    className="block bg-surface-raised px-4 py-2 sm:table-row sm:p-0"
                  >
                    <td
                      colSpan={showPerPiece ? 5 : 4}
                      className="block text-xs font-semibold uppercase tracking-wider text-navy/70 sm:table-cell sm:px-4 sm:py-2"
                    >
                      {row.label}
                    </td>
                  </tr>
                );
              }
              if (row.kind === "subtotal") return null; // W-1485 PR-3: no stored subtotal passed here, so none is printed
              const item = row.item;
              const msrp = itemMsrp(item);
              // SA-827: pieces / components layouts come from pricing; everything else is today's row.
              const display = invoiceItemDisplayLines(item);
              const groupRow = (
                <tr
                  key={item.id}
                  data-testid={
                    display.layout === "components"
                      ? `display-group-row-${item.id}`
                      : `invoice-line-${item.id}`
                  }
                  className="block space-y-1 px-4 py-3 hover:bg-surface-raised/50 sm:table-row sm:space-y-0 sm:p-0"
                >
                  <td className="block text-sm font-medium text-navy sm:table-cell sm:px-4 sm:py-3">
                    {item.description}
                    {item.notes?.trim() && (
                      <LineNote note={item.notes} className="text-xs text-navy/60" />
                    )}
                    {/* Today and the pieces fallback (component sums mismatch) keep the "(included)" sub-lines. */}
                    {display.layout !== "components" && (
                      <ComponentSubLines components={item.components} />
                    )}
                  </td>
                  <td
                    data-testid={`invoice-line-qty-${item.id}`}
                    data-label="Qty"
                    className="flex items-baseline justify-between gap-3 text-sm before:text-xs before:uppercase before:tracking-wider before:text-navy/70 before:content-[attr(data-label)] sm:table-cell sm:px-4 sm:py-3 sm:text-right sm:before:hidden text-navy"
                  >
                    <span className="text-right">
                      {display.layout === "pieces"
                        ? displayQtyText(display.qty, display.unitLabel)
                        : invoiceLineQtyText(item)}
                      {/* BUY_N_GET_M: name the free units, or the reduced subtotal
                        reads as a pricing error. */}
                      {Number(item.promoFreeUnits ?? 0) > 0 && (
                        <p className="mt-0.5 inline-flex items-center rounded-full bg-buyer-50 px-1.5 py-0.5 text-[10px] font-semibold text-buyer-700">
                          {Number(item.promoFreeUnits)} free
                        </p>
                      )}
                    </span>
                  </td>
                  <td
                    data-testid={`invoice-line-unit-${item.id}`}
                    data-label="Unit price"
                    className="flex items-baseline justify-between gap-3 text-sm before:text-xs before:uppercase before:tracking-wider before:text-navy/70 before:content-[attr(data-label)] sm:table-cell sm:px-4 sm:py-3 sm:text-right sm:before:hidden text-navy/70"
                  >
                    <span className="whitespace-nowrap text-right tabular-nums">
                      {display.layout === "pieces"
                        ? basePriceText(display.unitPrice)
                        : fmt(Number(item.unitPrice))}
                      {/* Suggested retail price, snapshotted at line creation. Keyed off
                        data presence, not the addon flag, so an issued invoice keeps
                        rendering it even if the seller later loses the MSRP addon. */}
                      {msrp != null && (
                        <p className="mt-0.5 text-[10px] text-navy/50">
                          MSRP {fmt(msrp)}/{baseUnitSuffix(item.perBaseUnit)}
                        </p>
                      )}
                    </span>
                  </td>
                  {showPerPiece &&
                    (item.perBaseUnit && display.layout === "today" ? (
                      <td
                        data-testid={`invoice-line-per-piece-${item.id}`}
                        data-label="Per piece"
                        className="flex items-baseline justify-between gap-3 text-sm before:text-xs before:uppercase before:tracking-wider before:text-navy/70 before:content-[attr(data-label)] sm:table-cell sm:px-4 sm:py-3 sm:text-right sm:before:hidden text-navy/70"
                      >
                        <span className="whitespace-nowrap text-right tabular-nums">
                          {formatPerBaseUnitPrice(item.perBaseUnit)}
                        </span>
                      </td>
                    ) : (
                      <td className="hidden sm:table-cell" />
                    ))}
                  <td
                    data-testid={`invoice-line-subtotal-${item.id}`}
                    data-label="Subtotal"
                    className="flex items-baseline justify-between gap-3 text-sm before:text-xs before:uppercase before:tracking-wider before:text-navy/70 before:content-[attr(data-label)] sm:table-cell sm:px-4 sm:py-3 sm:text-right sm:before:hidden font-medium text-navy"
                  >
                    <span className="whitespace-nowrap text-right tabular-nums">
                      {fmt(Number(item.subtotal))}
                    </span>
                  </td>
                </tr>
              );
              if (display.layout === "components") {
                return (
                  <InvoiceDisplayRows
                    key={item.id}
                    lines={display}
                    itemId={item.id}
                    fmt={fmt}
                    variant="buyer"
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

      {invoice.accountPlace === "bottom" ? account : null}

      {/* Payment history */}
      {invoice.payments && invoice.payments.length > 0 && (
        <div className="rounded-xl border border-surface-border bg-white overflow-x-auto mb-6">
          <div className="border-b border-surface-border bg-surface-raised px-4 py-3">
            <h2 className="text-sm font-semibold text-navy">
              Payment history ({invoice.payments.length})
            </h2>
          </div>
          <table className="min-w-[480px] w-full">
            <thead>
              <tr className="border-b border-surface-border text-xs text-navy/70 uppercase tracking-wider">
                <th className="px-4 py-2.5 text-left">Date</th>
                <th className="px-4 py-2.5 text-left">Method</th>
                <th className="px-4 py-2.5 text-left">Status</th>
                <th className="px-4 py-2.5 text-right">Amount</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-surface-border">
              {invoice.payments.map((p) => {
                const badge = paymentRowBadge(p);
                const voided = p.status === "VOID";
                return (
                  <tr key={p.id} className="hover:bg-surface-raised/50">
                    <td className="px-4 py-3 text-sm text-navy">
                      {fmtPaymentDay(p.day, p.paidAt ?? p.createdAt ?? null)}
                    </td>
                    <td className="px-4 py-3 text-sm text-navy/70">
                      {paymentMethodLabel(p.method)}
                    </td>
                    <td className="px-4 py-3 text-sm">
                      {badge && <Badge variant={badge.variant}>{badge.label}</Badge>}{" "}
                      <MovedToCredit payment={p} />
                    </td>
                    <td
                      className={`px-4 py-3 text-right text-sm font-medium ${
                        voided ? "text-danger line-through" : "text-success"
                      }`}
                    >
                      {fmt(Number(p.amount))}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Notes */}
      {invoice.notes && (
        <div className="rounded-xl border border-surface-border bg-white p-4 mb-6">
          <p className="text-xs text-navy/70 mb-1">Notes</p>
          <p className="text-sm text-navy">{invoice.notes}</p>
        </div>
      )}

      {/* Terms */}
      {termsText && (
        <div className="rounded-xl border border-surface-border bg-white p-4">
          <p className="text-xs text-navy/70 mb-1">Terms and conditions</p>
          <p className="text-sm text-navy">{termsText}</p>
        </div>
      )}
    </div>
  );
}
