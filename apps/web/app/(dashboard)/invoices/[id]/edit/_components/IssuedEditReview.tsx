"use client";

import { useState } from "react";
import type { InvoiceEditPreview, InvoiceStatus } from "@routeflow/types";
import { Button } from "@routeflow/ui/web";
import { INVOICE_STALE_COPY } from "@/lib/invoice-stale";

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

export function IssuedEditReview({
  preview,
  saving,
  consent,
  stale,
  onReload,
  onSave,
  onBack,
}: {
  preview: InvoiceEditPreview;
  saving: boolean;
  /** Set when the server asked for consent: its own figures, shown and echoed, never computed here. */
  consent?: { storedTotal: number; newTotal: number; cause?: string } | null;
  /** A 409 INVOICE_STALE on save: the same notice the editor shows, here, since this step replaces it. */
  stale?: boolean;
  onReload?: () => void;
  /** W-1721: the optional reason, trimmed; undefined when left empty. */
  onSave: (reason?: string) => void;
  onBack: () => void;
}) {
  const canSave = preview.route === "in_place";
  const [reason, setReason] = useState("");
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
      {preview.route === "credit_note" && (
        <p className="text-sm text-navy">
          Paid {fmt(preview.paid)}. The new total {fmt(preview.totalAfter)} is {fmt(preview.excess)}{" "}
          less than that. Add a credit note for the difference instead.
        </p>
      )}
      {preview.route === "dated_note" && (
        <p className="text-sm text-navy">
          {monthOf(preview.periodKey)} is a filed tax month, so this invoice can&apos;t be changed
          in place.
        </p>
      )}
      {preview.route === "through_order" && (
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
      {canSave && preview.stockEffect.length > 0 && preview.stockOwner === "order" && (
        <p className="text-xs text-navy/70">
          Stock stays with the order. This edit doesn&apos;t move it.
        </p>
      )}
      {canSave && preview.stockEffect.length > 0 && preview.stockOwner === "none" && (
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
            onClick={() => onSave(reason.trim() || undefined)}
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
