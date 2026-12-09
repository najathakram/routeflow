"use client";

import { useState } from "react";
import {
  SHIPPED_LINE_ANSWER_VALUES,
  type InvoiceEditPreview,
  type InvoiceStatus,
  API_ERROR_CODES,
  type ShippedLineAnswerValue,
} from "@routeflow/types";
import { Button } from "@routeflow/ui/web";
import { INVOICE_STALE_COPY } from "@/lib/invoice-stale";
import { invoiceRefusalSentence } from "@/lib/invoice-edit-refusal-copy";
import { formatMoney } from "@/lib/format";
import type { MemoInvoice } from "../../../../credit-notes/_components/CreditMemoForm";
import { CreditMemoForDifference, type MemoHold } from "./CreditMemoForDifference";

/**
 * IF-2.13: the "What changes" step of an issued edit. Every figure is the server's `/edit-preview` answer, shown as
 * given; this file does no money arithmetic (issued-edit-no-client-money.test.ts pins that).
 */
const fmt = (n: number | null) => (n == null ? "-" : n.toFixed(2));
const STATUS: Record<InvoiceStatus, string> = {
  DRAFT: "Draft",
  SENT: "Sent",
  VIEWED: "Viewed",
  OVERDUE: "Overdue",
  PARTIAL: "Part paid",
  PAID: "Paid",
  VOID: "Void",
  WRITTEN_OFF: "Written off",
};
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const monthOf = (periodKey: string | null) => {
  const m = /^(\d{4})-(\d{2})$/.exec(periodKey ?? "");
  return m ? `${MONTHS[Number(m[2]) - 1]} ${m[1]}` : "That month";
};

/** IF-1S.4 PR 4b: the words for each answer (the values are the DTO's enum, `SHIPPED_LINE_ANSWER_VALUES`). */
const ANSWER_COPY: Record<ShippedLineAnswerValue, { label: string; hint: string }> = {
  KEPT: { label: "They were kept", hint: "The customer keeps them. You bill less." },
  CAME_BACK: {
    label: "They came back",
    hint: "You bill less and the pieces go back on the shelf.",
  },
};
const OVERPAY_COPY =
  "This would take the invoice below what was already paid. Add a credit memo for the difference instead.";

/**
 * W-1884: the money sentence over a credit-note route with something left to credit. Every figure is the server's (`paid`,
 * `totalAfter`, `creditedBefore`, `excess`) or a stored amount (`nonCashPaid`: applied credit and advance); nothing is worked
 * out here. `excess` is net of earlier credit memos and of non-cash paid, so each is named and the figures sum:
 * paid - applied credit/advance - earlier memos - new total = what can be credited. With neither, the short form already sums.
 */
function sumsSentence(preview: InvoiceEditPreview, nonCashPaid: number): string {
  const paid = formatMoney(preview.paid);
  const total = formatMoney(preview.totalAfter);
  if (!(preview.creditedBefore > 0) && !(nonCashPaid > 0))
    return `Paid ${paid}. The new total ${total} is ${formatMoney(preview.excess)} less than that. Add a credit memo for the difference instead.`;
  const parts = [`Paid ${paid}.`, `New total ${total}.`];
  if (nonCashPaid > 0) parts.push(`Applied credit or advance ${formatMoney(nonCashPaid)}.`);
  if (preview.creditedBefore > 0)
    parts.push(`Earlier credit memos ${formatMoney(preview.creditedBefore)}.`);
  parts.push(`You can credit up to ${formatMoney(preview.excess)}.`);
  return parts.join(" ");
}

export function IssuedEditReview({
  preview: serverPreview,
  saving,
  consent,
  stale,
  onReload,
  onSave,
  onBack,
  creditMemo,
  onRerunPreview,
}: {
  preview: InvoiceEditPreview;
  saving: boolean;
  /** Set when the server asked for consent: its own figures, shown and echoed, never computed here. */
  consent?: { storedTotal: number; newTotal: number; cause?: string } | null;
  /** A 409 INVOICE_STALE on save: the same notice the editor shows, here, since this step replaces it. */
  stale?: boolean;
  onReload?: () => void;
  /** W-1721: the optional reason, trimmed; undefined when left empty. IF-1S.4 PR 4b: `shippedLines` only when a shipped line is cut. */
  onSave: (
    reason?: string,
    shippedLines?: Array<{ orderItemId: string; answer: ShippedLineAnswerValue }>,
  ) => void;
  onBack: () => void;
  /** W-1722: this invoice and its customer; with them a below-paid edit offers the credit memo for the difference. */
  creditMemo?: {
    customer: { id: string; businessName: string };
    invoice: MemoInvoice;
    /** The invoice's `updatedAt` this review was opened on, sent with the memo so a changed invoice is refused. */
    invoiceUpdatedAt?: string;
    /** The page's holder for the memo's key and "made" state, so Back and Review again does not lose them. */
    hold?: MemoHold;
    /** What was paid by an applied credit note or advance (not cash); a memo is made only for cash paid beyond the total. */
    nonCashPaid?: number;
  };
  /** W-1884: re-run the edit preview on the same body; called when the server refuses a memo as more than is left to credit. */
  onRerunPreview?: () => void;
}) {
  const [reason, setReason] = useState("");
  const [answer, setAnswer] = useState<ShippedLineAnswerValue>("KEPT");
  // An invoice-led sale edit: the server priced each answer; show the chosen one's own figures, as given.
  const sale = serverPreview.saleEdit;
  const cuts = sale?.shippedCuts ?? [];
  const chosen = sale?.byAnswer[answer];
  const preview: InvoiceEditPreview = chosen
    ? {
        ...serverPreview,
        route: chosen.route,
        statusAfter: chosen.statusAfter,
        totalAfter: chosen.totalAfter,
        subtotalAfter: chosen.subtotalAfter,
        taxAfter: chosen.taxAfter,
        taxDifference: chosen.taxDifference,
        balanceAfter: chosen.balanceAfter,
      }
    : serverPreview;
  const retryable = !!chosen?.retryable;
  // W-1757: what the save would refuse, from the server's own judge. A consent ask is never one (it arrives as `consent`).
  const refusedReason = serverPreview.wouldRefuse ?? null;
  const canSave =
    preview.route === "in_place" && !retryable && !chosen?.wouldRefuse && !refusedReason;
  return (
    <div className="mx-auto flex max-w-xl flex-col gap-4 p-6" data-testid="issued-edit-review">
      <h2 className="text-lg font-semibold text-navy">What changes</h2>
      {stale && (
        <div
          role="alert"
          data-testid="invoice-stale-notice"
          className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-navy"
        >
          <p>{INVOICE_STALE_COPY}</p>
          <Button className="mt-2" variant="secondary" size="sm" onClick={onReload}>
            Reload
          </Button>
        </div>
      )}
      {preview.route === "credit_note" && preview.excess > 0 && (
        <p className="text-sm text-navy" data-testid="credit-memo-sums">
          {sumsSentence(preview, creditMemo?.nonCashPaid ?? 0)}
        </p>
      )}
      {preview.route === "credit_note" && preview.excess <= 0 && (
        // Nothing is left to credit; say why, in ONE sentence: earlier credit memos first, else applied credit or an advance.
        <>
          {preview.creditedBefore > 0 ? (
            <p className="text-sm text-navy">
              Earlier credit memos from this invoice: {formatMoney(preview.creditedBefore)}. Nothing
              more can be credited here.
            </p>
          ) : (
            (creditMemo?.nonCashPaid ?? 0) > 0 && (
              <p className="text-sm text-navy">
                {formatMoney(creditMemo?.nonCashPaid)} of what was paid is credit or an advance
                applied to this invoice. Take that back off the invoice instead of making a memo for
                it.
              </p>
            )
          )}
        </>
      )}
      {preview.route === "credit_note" &&
        creditMemo &&
        preview.excess > 0 &&
        preview.totalAfter != null && (
          <div>
            <CreditMemoForDifference
              excess={preview.excess}
              overTotal={preview.totalAfter}
              reductionLines={preview.reductionLines}
              customer={creditMemo.customer}
              invoice={creditMemo.invoice}
              invoiceUpdatedAt={creditMemo.invoiceUpdatedAt}
              hold={creditMemo.hold}
              onExcessRefused={onRerunPreview}
            />
          </div>
        )}
      {preview.route === "dated_note" && (
        <p className="text-sm text-navy">
          {monthOf(preview.periodKey)} is a filed tax month, so this invoice can&apos;t be changed
          in place.
        </p>
      )}
      {cuts.length > 0 && (
        <fieldset className="flex flex-col gap-2 text-sm text-navy" data-testid="shipped-answer">
          <legend className="font-medium">What happened to them?</legend>
          <ul className="flex flex-col gap-1 text-navy/80">
            {cuts.map((c) => (
              <li key={c.orderItemId} data-testid={`shipped-cut-${c.orderItemId}`}>
                {c.description}: {c.delivered} delivered, on the invoice {c.qtyBefore} →{" "}
                {c.qtyAfter}
              </li>
            ))}
          </ul>
          {SHIPPED_LINE_ANSWER_VALUES.map((v) => (
            <label key={v} className="flex items-start gap-2">
              <input
                type="radio"
                name="shipped-answer"
                className="mt-1"
                checked={answer === v}
                onChange={() => setAnswer(v)}
              />
              <span>
                {ANSWER_COPY[v].label}
                <span className="block text-xs text-navy/70">{ANSWER_COPY[v].hint}</span>
              </span>
            </label>
          ))}
        </fieldset>
      )}
      {refusedReason && (
        <p role="alert" className="text-sm text-danger" data-testid="issued-edit-would-refuse">
          {invoiceRefusalSentence(refusedReason, serverPreview.refusal)}
        </p>
      )}
      {retryable && (
        <p role="status" className="text-sm text-navy">
          We couldn&apos;t check this just now. Go back to editing and try again.
        </p>
      )}
      {!retryable && chosen?.wouldRefuse && (
        <p className="text-sm text-navy">
          {chosen.wouldRefuse === API_ERROR_CODES.ORDER_EDIT_WOULD_OVERPAY
            ? OVERPAY_COPY
            : "This change can't be saved."}
        </p>
      )}
      {!chosen && preview.route === "through_order" && (
        <p className="text-sm text-navy">This invoice changes through its order.</p>
      )}
      {canSave && consent && (
        <p className="text-sm text-navy">
          This invoice&apos;s total was set{" "}
          {consent.cause === "OLDER_TAX" ? "at an older tax rate" : "by hand"}:{" "}
          {fmt(consent.storedTotal)} now becomes {fmt(consent.newTotal)}.
        </p>
      )}
      {canSave && (
        <dl className="grid grid-cols-2 gap-2 text-sm text-navy">
          <dt>Total</dt>
          <dd>
            {fmt(preview.totalBefore)} → {fmt(preview.totalAfter)}
          </dd>
          {preview.taxDifference != null && preview.taxDifference !== 0 && (
            <>
              <dt>Tax</dt>
              <dd>
                {fmt(preview.taxBefore)} → {fmt(preview.taxAfter)}
              </dd>
            </>
          )}
          <dt>Paid</dt>
          <dd>{fmt(preview.paid)}</dd>
          <dt>New balance</dt>
          <dd>{fmt(preview.balanceAfter)}</dd>
          <dt>Status</dt>
          <dd>
            {STATUS[(preview.statusAfter ?? preview.statusBefore) as InvoiceStatus] ??
              preview.statusBefore}
          </dd>
        </dl>
      )}
      {canSave && chosen && (
        <p className="text-xs text-navy/70">
          {chosen.stock.some((r) => r.pieces > 0)
            ? "The pieces go back on the shelf."
            : chosen.stock.some((r) => r.pieces < 0)
              ? "Stock goes out."
              : "Stock doesn't change."}
        </p>
      )}
      {canSave && !chosen && preview.stockEffect.length > 0 && preview.stockOwner === "order" && (
        <p className="text-xs text-navy/70">
          Stock stays with the order. This edit doesn&apos;t move it.
        </p>
      )}
      {canSave && !chosen && preview.stockEffect.length > 0 && preview.stockOwner === "none" && (
        <p className="text-xs text-navy/70">
          This invoice doesn&apos;t track stock, so nothing moves.
        </p>
      )}
      {canSave && (
        <label className="flex flex-col gap-1 text-sm text-navy">
          Why are you changing this? (optional)
          <input
            type="text"
            maxLength={500}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            className="rounded-md border border-navy/20 px-2 py-1"
          />
          <span className="text-xs text-navy/70">{reason.length}/500</span>
        </label>
      )}
      <div className="flex gap-2">
        {canSave && (
          <Button
            onClick={() =>
              cuts.length > 0
                ? onSave(
                    reason.trim() || undefined,
                    cuts.map((c) => ({ orderItemId: c.orderItemId, answer })),
                  )
                : onSave(reason.trim() || undefined)
            }
            loading={saving}
            disabled={saving}
          >
            {consent ? `Save at ${fmt(consent.newTotal)}` : "Save changes"}
          </Button>
        )}
        <Button variant={canSave ? "secondary" : "primary"} onClick={onBack} disabled={saving}>
          Back to editing
        </Button>
      </div>
    </div>
  );
}
