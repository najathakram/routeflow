"use client";

import * as React from "react";
import Link from "next/link";
import { wrapBetween } from "@routeflow/pricing";
import {
  adjustmentLabel,
  formatReceiptMoney as money,
  type CounterReceiptModel,
} from "@/lib/counter-receipt";
import { describeReturnReason } from "@/lib/reason-copy";
import { returnedItemQtyText } from "@/lib/return-line-qty";
import { ReadOnlyHint, WriteLink } from "@/lib/read-only-gate";

/**
 * The ONE printable receipt view: the live receipt and the Today's-sales reprint both render through it, so a reprint can
 * never drift from the receipt the customer first saw. `reprintLabel` ("Reprint · Sold …") marks a reprint.
 */
export function CounterReceiptView({
  model: m,
  logoUrl,
  reprintLabel,
  reprintedBy,
  headingRef,
}: {
  model: CounterReceiptModel;
  logoUrl?: string | null;
  reprintLabel?: string;
  /** Who reprinted it, beside the sale's own `Cashier:` line (the model's `cashier`, from the stored `soldBy`). */
  reprintedBy?: string | null;
  /** POS-1: the screen focuses this heading when the receipt appears. */
  headingRef?: React.Ref<HTMLHeadingElement>;
}) {
  // B1470: money the customer still owes on a recorded sale is carried on their account: say so, in the checkout's own words
  // ("On account"). A payment that was not recorded, and a sale with a return on it (the figure nets credit), keep "Balance due".
  const hasReturn = !!(
    m.returned ||
    m.refunded ||
    m.creditKept ||
    m.creditUsed ||
    m.returnPending ||
    m.returnItems?.length
  );
  const onAccountBalance = !m.paymentNotRecorded && !hasReturn && m.balanceDue > 0;
  const hasHeader = logoUrl || m.header.name || m.header.addressLines.length > 0 || m.header.phone;

  return (
    <div
      className="space-y-4 print:w-full print:max-w-none print:space-y-2 print:p-0 print:text-black"
      data-testid="receipt-print-root"
    >
      {/* mounted only while the receipt is on screen, so the page size applies to this print and no other: 80 mm paper, 72 mm printable */}
      <style>{`@media print { @page { size: 80mm auto; margin: 4mm; } }`}</style>
      {hasHeader ? (
        <div className="text-center text-sm" data-testid="receipt-header">
          {logoUrl ? (
            // eslint-disable-next-line @next/next/no-img-element -- a tenant-hosted logo of unknown size
            <img src={logoUrl} alt="" className="mx-auto mb-1 max-h-12" />
          ) : null}
          {m.header.name ? <p className="text-lg font-semibold">{m.header.name}</p> : null}
          {m.header.addressLines.map((a) => (
            <p key={a}>{a}</p>
          ))}
          {m.header.phone ? <p>{m.header.phone}</p> : null}
        </div>
      ) : null}
      <h1
        ref={headingRef}
        tabIndex={-1}
        className="text-xl font-semibold outline-none print:text-base"
      >
        Receipt
      </h1>
      <div className="text-sm text-navy/70 print:text-black">
        <p data-testid="receipt-numbers">
          Order {m.orderNumber} · Invoice {m.invoiceNumber}
        </p>
        {reprintLabel ? <p data-testid="receipt-reprint">{reprintLabel}</p> : null}
        {/* a dated sale shows its sale day and the entry time on the reprint too, like the live receipt */}
        {!reprintLabel || m.enteredLabel ? (
          <p data-testid="receipt-date">
            {m.enteredLabel ? "Sale date " : ""}
            {m.dateLabel}
          </p>
        ) : null}
        {m.enteredLabel ? (
          <p className="text-xs" data-testid="receipt-entered">
            Entered {m.enteredLabel}
          </p>
        ) : null}
        {/* owner ruling: who reprinted it and who sold it are staff-facing, on screen only; the printed copy (the customer's) omits both */}
        {reprintedBy ? (
          <p className="print:hidden" data-testid="receipt-reprinted-by">
            Reprinted by {reprintedBy}
          </p>
        ) : null}
        {m.customerName ? <p data-testid="receipt-customer">Customer: {m.customerName}</p> : null}
        {m.cashier ? (
          <p className="print:hidden" data-testid="receipt-cashier">
            Cashier: {m.cashier}
          </p>
        ) : null}
      </div>
      <ul className="divide-y text-sm">
        {m.lines.map((l) => (
          <li
            key={l.key}
            className="flex justify-between gap-2 py-1"
            data-testid={`receipt-line-${l.key}`}
          >
            <span>
              {l.name}
              <span className="block text-xs text-navy/60 print:text-black">{l.detail}</span>
              {l.note ? (
                <span
                  className="block break-words text-xs text-navy/70 print:text-black"
                  data-testid="receipt-line-note"
                >
                  {l.note}
                </span>
              ) : null}
            </span>
            {l.original != null ? (
              <span className="text-right tabular-nums">
                <s
                  className="block text-xs text-navy/60 print:text-black"
                  data-testid="receipt-line-original"
                >
                  {money(l.original)}
                </s>
                <span data-testid="receipt-line-net">{money(l.total)}</span>
                <span
                  className="block text-xs text-navy/70 print:text-black"
                  data-testid="receipt-line-discount"
                >
                  Discount −{money(l.discount)}
                </span>
              </span>
            ) : (
              <span className="tabular-nums">{money(l.total)}</span>
            )}
          </li>
        ))}
      </ul>
      {m.productTotals ? (
        // W-2719: the business picked the receipt, so this prints: the name wraps, the number stays on its line
        <section
          aria-labelledby="receipt-product-totals-heading"
          className="border-t pt-2 text-sm"
          data-testid="receipt-product-totals"
        >
          <h2 id="receipt-product-totals-heading" className="font-semibold">
            Total by product
          </h2>
          <ul>
            {m.productTotals.map((row) => (
              <li key={row.key} className="flex justify-between gap-2 py-0.5">
                <span className="min-w-0 break-words">{row.name}</span>
                <span className="max-w-[65%] shrink-0 text-right tabular-nums">
                  {wrapBetween(row.headline)}
                  {row.detail ? (
                    <span className="block text-xs text-navy/60 print:text-black">
                      {wrapBetween(row.detail)}
                    </span>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {m.onAccount ? (
        <div
          role="status"
          className="space-y-1 rounded border border-navy/20 bg-navy/5 p-3 text-sm"
          data-testid="counter-on-account"
        >
          <p className="font-semibold">On account</p>
          <p>{money(m.balanceDue)} balance due on account</p>
        </div>
      ) : null}
      {m.paymentNotRecorded ? (
        <div
          role="status"
          className="space-y-2 rounded border border-amber-300 bg-amber-50 p-3 text-sm"
          data-testid="counter-payment-not-recorded"
        >
          <p className="font-semibold">
            Sale recorded — payment {m.paymentUnconfirmed ? "not confirmed" : "not recorded"}
          </p>
          <WriteLink
            href={`/invoices/${m.invoiceId}`}
            className="inline-flex min-h-[44px] min-w-[44px] items-center text-brand-700 underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-600 print:hidden"
          >
            Record payment
          </WriteLink>
          <ReadOnlyHint className="text-xs text-slate-600 print:hidden" />
        </div>
      ) : null}
      <dl className="space-y-1 text-sm">
        <div className="flex justify-between" data-testid="receipt-subtotal">
          <dt>Subtotal</dt>
          <dd>{money(m.subtotal)}</dd>
        </div>
        {m.discounts > 0 ? (
          <div className="flex justify-between" data-testid="receipt-discounts">
            <dt>Discount</dt>
            <dd>−{money(m.discounts)}</dd>
          </div>
        ) : null}
        {m.tax !== 0 ? (
          <div className="flex justify-between" data-testid="receipt-tax">
            <dt>{adjustmentLabel(m.taxRatePercent)}</dt>
            <dd>{money(m.tax)}</dd>
          </div>
        ) : null}
        {m.charges.map((c) => (
          <div key={c.key} className="flex justify-between" data-testid={`receipt-charge-${c.key}`}>
            <dt>{c.label}</dt>
            <dd>{money(c.amount)}</dd>
          </div>
        ))}
        {m.adjustments !== 0 ? (
          <div className="flex justify-between" data-testid="receipt-adjustment">
            <dt>Adjustments</dt>
            <dd>{money(m.adjustments)}</dd>
          </div>
        ) : null}
        <div className="flex justify-between text-lg font-semibold" data-testid="receipt-total">
          <dt>Total</dt>
          <dd>{money(m.total)}</dd>
        </div>
        {m.methodLabel ? (
          <div className="flex justify-between" data-testid="receipt-method">
            <dt>Payment method</dt>
            <dd>{m.methodLabel}</dd>
          </div>
        ) : null}
        {m.showPaid ? (
          <div className="flex justify-between" data-testid="receipt-paid">
            <dt>Paid</dt>
            <dd>{money(m.paid)}</dd>
          </div>
        ) : null}
        {m.returned ? (
          // SA-838a: credit applied to this sale is its own line (never in Paid, the only return figure Balance due subtracts)
          <div className="flex justify-between" data-testid="receipt-returned">
            <dt>Returned</dt>
            <dd>−{money(m.returned)}</dd>
          </div>
        ) : null}
        {m.returnItems?.length ? (
          // SA-1211 A1.1: what came back and why (the server's stored return lines and sold-line snapshots; the credit is the lines below, once)
          <div data-testid="receipt-return-items">
            <dt>Returned items</dt>
            {m.returnItems.map((item, n) => (
              <dd key={n} data-testid="receipt-return-item">
                {`${item.name} · ${returnedItemQtyText(item)} · ${describeReturnReason(item.reason ?? "")}`}
              </dd>
            ))}
          </div>
        ) : null}
        {m.refunded ? (
          // an info line: money handed back outside RouteFlow, never subtracted
          <div data-testid="receipt-refunded">
            <dt>Refunded {money(m.refunded)} (returned items)</dt>
          </div>
        ) : null}
        {m.creditKept ? (
          // an info line: credit left on the customer's account, never subtracted
          <div data-testid="receipt-credit-kept">
            <dt>Credit kept {money(m.creditKept)} (returned items)</dt>
          </div>
        ) : null}
        {m.creditUsed ? (
          // an info line: credit the return made that was spent on another order, never subtracted here
          <div data-testid="receipt-credit-used">
            <dt>Credit used {money(m.creditUsed)} (returned items)</dt>
          </div>
        ) : null}
        {m.showBalance ? (
          <div className="flex justify-between">
            <dt>{onAccountBalance ? "On account" : "Balance due"}</dt>
            <dd>{money(m.balanceDue)}</dd>
          </div>
        ) : null}
        {m.returnPending ? (
          // a return that is not settled yet: no amount, nothing subtracted
          <div data-testid="receipt-return-pending">
            <dt>Return in progress</dt>
          </div>
        ) : null}
        {m.tendered != null ? (
          <div className="flex justify-between" data-testid="receipt-tendered">
            <dt>Tendered</dt>
            <dd>
              {money(m.tendered)}
              {m.tenderedAsEntered ? (
                <span className="ml-1 text-xs text-navy/60 print:text-black">as entered</span>
              ) : null}
            </dd>
          </div>
        ) : null}
        {m.change != null ? (
          // W-715: change is the headline only when there is change; an exact sale reads it as a normal row (Total stays the one headline)
          <div
            className={
              m.change > 0 ? "flex justify-between text-lg font-semibold" : "flex justify-between"
            }
            data-testid="receipt-change"
          >
            <dt>Change</dt>
            <dd>
              {money(m.change)}
              {m.changeAsEntered ? (
                <span className="ml-1 text-xs font-normal text-navy/60 print:text-black">
                  as entered
                </span>
              ) : null}
            </dd>
          </div>
        ) : null}
      </dl>
      {m.footer ? (
        // SA-762r: the footer is the business's own text: a React text node (escaped), never markup
        <p
          className="whitespace-pre-line break-words text-center text-sm text-navy/70 print:text-black"
          data-testid="receipt-footer"
        >
          {m.footer}
        </p>
      ) : null}
    </div>
  );
}
