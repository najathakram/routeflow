import * as React from "react";
import { asOfText, OTHER_ITEMS_TITLE } from "@routeflow/pricing";
import { INVOICE_ACCOUNT_LABELS } from "@routeflow/types";
import { useTenantTimeZoneQuery } from "@/lib/tenant-timezone";

// A fixed sample of the invoice PDF, so a flip of the layout switches shows at once. The totals mirror the PDF's order and
// words (guarded by apps/api/src/invoices/invoice-pdf-template.labels.spec.ts).

export interface InvoiceLayoutFlags {
  hideOriginalPrice?: boolean;
  hideBarcodes?: boolean;
  hidePerPiece?: boolean;
  hideSectionSubtotals?: boolean; // W-1485
  showCategorySections?: boolean; // W-1485
  hideAmountPaid?: boolean;
  hideBalanceDue?: boolean;
  showAccountBalance?: boolean;
  accountBalanceMode?: "owed" | "account";
  hideDueTerms?: boolean; // W-1486
  showPaymentInstructions?: boolean; // W-1486
  footerText?: string; // W-1486
}

const BARS = [2, 1, 3, 1, 2, 2, 1, 3, 1, 1, 2, 3, 1, 2, 1, 3, 2, 1];
const SAMPLE_CODE = "0123456789";
// One sample Balance Due: the account block's "This invoice" row is the same figure (T16 on the sample).
const SAMPLE_BALANCE = "$30.00";
const TOTALS = [
  ["Total", "$45.00"],
  ["Amount Paid", "$15.00"],
  ["Balance Due", SAMPLE_BALANCE],
] as const;
// SA-1197: a fixed sample of the account block (the real one is the server's figures, never added on a screen).
const SAMPLE_OTHERS = "$30.00";
const SAMPLE_OPEN = "$60.00";
const SAMPLE_CREDIT = "$20.00";
const SAMPLE_AFTER_CREDIT = "$40.00";
// SA-1209 D3: a fixed sample instant, printed by the same formatter as the real block, in the business's zone
// (America/Chicago only until /settings has answered).
const SAMPLE_INSTANT = "2026-11-21T22:46:00.000Z";
const SAMPLE_ZONE = "America/Chicago";
const API_FALLBACK_ZONE = "UTC";
// Sample lines: $40.00 (2 boxes) + $5.00 = the $45.00 Total, with grouping on or off.
const SAMPLE_CATEGORY = "Sample category";

/**
 * R-32 L5 / R-33 L4: the zone the API would print. It mirrors the API's read-side check (`isValidTimeZone` in
 * apps/api/src/common/tenant-time-zone.ts: a name starting with a letter that Intl knows, legacy aliases allowed), so a
 * stored zone this browser cannot format falls back to UTC as the PDF does, instead of throwing a RangeError.
 */
function previewZone(zone: string | undefined, answered: boolean): string {
  if (zone && /^[A-Za-z]/.test(zone)) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: zone });
      return zone;
    } catch {
      /* unknown here: the API prints UTC for it too */
    }
  }
  return answered ? API_FALLBACK_ZONE : SAMPLE_ZONE;
}

function SectionHeading({ title }: { title: string }) {
  return (
    <p
      data-testid="preview-section-heading"
      className="text-xs font-semibold uppercase tracking-wide text-navy/70"
    >
      {title}
    </p>
  );
}

function SectionSubtotal({ title, amount }: { title: string; amount: string }) {
  return (
    <div data-testid="preview-section-total" className="flex justify-between text-xs font-semibold">
      <span>{title} subtotal</span>
      <span className="money">{amount}</span>
    </div>
  );
}

export function InvoiceLayoutPreview({ layout }: { layout: InvoiceLayoutFlags }) {
  const tz = useTenantTimeZoneQuery();
  const sampleAsOf = asOfText(SAMPLE_INSTANT, previewZone(tz.zone, tz.answered));
  const showOriginal = !layout.hideOriginalPrice;
  const showBarcode = !layout.hideBarcodes;
  const showPerPiece = !layout.hidePerPiece;
  const grouped = layout.showCategorySections === true;
  return (
    <div>
      <h4 className="mb-2 text-sm font-semibold text-navy">Preview</h4>
      <div
        role="group"
        aria-label="Invoice preview"
        className="space-y-3 rounded-card border border-surface-border bg-white p-4 text-sm text-navy shadow-card"
      >
        {grouped ? <SectionHeading title={SAMPLE_CATEGORY} /> : null}
        <div className="flex items-start justify-between gap-3 border-b border-surface-border pb-2">
          <div>
            <p className="font-medium">Sample item, 2 boxes</p>
            {showBarcode ? (
              <div className="mt-1">
                <div aria-hidden="true" className="flex h-6 items-stretch gap-px">
                  {BARS.map((w, i) => (
                    <span
                      key={i}
                      className="bg-navy"
                      style={{ width: `${w}px`, opacity: i % 2 === 0 ? 1 : 0 }}
                    />
                  ))}
                </div>
                <p className="money text-xs text-navy/70">{SAMPLE_CODE}</p>
              </div>
            ) : null}
          </div>
          <div className="text-right">
            {showOriginal ? (
              <p
                data-testid="preview-original-price"
                className="money text-xs text-navy/70 line-through"
              >
                $24.00
              </p>
            ) : null}
            <p className="font-medium">
              <span className="money">$20.00</span>{" "}
              <span className="text-xs font-normal text-navy/70">/ box</span>
            </p>
            {showPerPiece ? (
              <p className="text-xs text-navy/70">
                <span>Per piece</span> <span className="money">$1.67</span>
              </p>
            ) : null}
          </div>
        </div>
        {grouped && !layout.hideSectionSubtotals ? (
          <SectionSubtotal title={SAMPLE_CATEGORY} amount="$40.00" />
        ) : null}
        {grouped ? <SectionHeading title={OTHER_ITEMS_TITLE} /> : null}
        <div data-testid="preview-extra-line" className="flex justify-between text-xs">
          <span>Sample extra item</span>
          <span className="money">$5.00</span>
        </div>
        {grouped && !layout.hideSectionSubtotals ? (
          <SectionSubtotal title={OTHER_ITEMS_TITLE} amount="$5.00" />
        ) : null}
        {layout.hideDueTerms ? null : (
          <p data-testid="preview-due-terms" className="text-xs text-navy/70">
            Due Date: Dec 21, 2026 · Terms: Net 30
          </p>
        )}
        <dl data-testid="preview-totals" className="space-y-1">
          {TOTALS.filter(
            ([label]) =>
              !(label === "Amount Paid" && layout.hideAmountPaid) &&
              !(label === "Balance Due" && layout.hideBalanceDue),
          ).map(([label, amount]) => (
            <div key={label} className="flex justify-between">
              <dt data-testid="preview-total-label">{label}</dt>
              <dd className="money">{amount}</dd>
            </div>
          ))}
        </dl>
        {layout.showAccountBalance ? (
          <div data-testid="preview-account" className="space-y-0.5 text-xs text-navy/70">
            {layout.hideBalanceDue ? null : (
              <p className="font-semibold">
                {INVOICE_ACCOUNT_LABELS.heading.replace("{asOf}", sampleAsOf)}
              </p>
            )}
            <dl className="space-y-0.5">
              {(layout.hideBalanceDue
                ? [
                    [
                      INVOICE_ACCOUNT_LABELS.openBalanceOn.replace("{asOf}", sampleAsOf),
                      SAMPLE_OPEN,
                    ],
                  ]
                : [
                    [INVOICE_ACCOUNT_LABELS.others, SAMPLE_OTHERS],
                    [INVOICE_ACCOUNT_LABELS.thisInvoice, SAMPLE_BALANCE],
                    [INVOICE_ACCOUNT_LABELS.openBalance, SAMPLE_OPEN],
                    // IF-4a (owner 2026-12-09): the sample customer has credit, so both modes print its rows.
                    [INVOICE_ACCOUNT_LABELS.creditAvailable, SAMPLE_CREDIT],
                    [INVOICE_ACCOUNT_LABELS.afterCredit, SAMPLE_AFTER_CREDIT],
                  ]
              ).map(([label, amount]) => (
                <div key={label} className="flex justify-between">
                  <dt>{label}</dt>
                  <dd className="money">{amount}</dd>
                </div>
              ))}
            </dl>
          </div>
        ) : null}
        {layout.showPaymentInstructions ? (
          <p data-testid="preview-how-to-pay" className="text-xs font-semibold">
            How to pay (your payment details print here)
          </p>
        ) : null}
        {layout.footerText?.trim() ? (
          <p data-testid="preview-footer-text" className="whitespace-pre-line text-xs text-navy/70">
            {layout.footerText.trim()}
          </p>
        ) : null}
      </div>
      <p className="mt-2 text-xs text-navy/70">
        Sample. Your invoices use your own items and amounts.
      </p>
    </div>
  );
}
