import { cn } from "@routeflow/ui/web";
import type { InvoiceAccountRow } from "@routeflow/types";
import { fmt } from "@/lib/formatting";
import { InvoiceAccountRows } from "@/components/InvoiceAccountRows";
import { OpenBalanceButton } from "@/components/account-statement/OpenBalanceButton";

export interface InvoiceTotalsSummaryProps {
  subtotal: number;
  discount: number;
  /** The REGULAR tax only: the levy is its own named charge in `chargeLines` (CQ-03). */
  taxAmount: number;
  /** One named line per regulated category ("CRV deposit", "Tobacco excise"), printed under Tax. */
  chargeLines?: ReadonlyArray<{ key: string; label: string; amount: number }>;
  shippingFee: number;
  /** Cash only (B421) — a credit note or advance is never included here. */
  amountPaid: number;
  /** Confirmed CREDIT_NOTE applications — reduces balanceDue, never cash. */
  creditApplied: number;
  /** Confirmed ADVANCE applications — reduces balanceDue, never cash. */
  advanceApplied: number;
  /** Absent for a person who may not see what is owed (W-3531): no row, never $0.00. */
  balanceDue?: number;
  /** W-3531: the invoice total and what is paid, as served; each prints a row when given. */
  total?: number;
  paid?: number;
  /** A DRAFT is not owed yet: its Balance due is neutral, never danger red or success green (SA-1066 M5). */
  isDraft?: boolean;
  /** W-1185: the lines/units count, already formatted ("12 lines · 30 boxes · 6 pcs"). Not money. */
  itemCount?: string;
  /** SA-1197: the server's account rows, printed as given under Balance due (never summed here, L-119). */
  accountBlock?: ReadonlyArray<InvoiceAccountRow>;
  /** SA-1197 A3: the invoice's customer, so the block's Open balance figure opens the statement sheet (U21). */
  customerId?: string | null;
}

/** SA-1197 A3: the statement's own figure taps; the heading and the two parts stay plain. */
const TAPS = new Set<InvoiceAccountRow["kind"]>(["openBalance", "openBalanceOn"]);

/**
 * The invoice detail page's line-items totals footer (Subtotal → Balance
 * due). Extracted from `page.tsx` (B421, independent review) so the
 * operator-facing wording — "Payments received" is cash only; "Credits
 * applied"/"Advance applied" are separate, neutral-styled lines, never
 * folded into "Paid" — is directly RTL-testable without mounting the whole
 * page (which needs auth/query-client/router context this component does
 * not). See `InvoiceTotalsSummary.test.tsx` and lesson L-159.
 */
export function InvoiceTotalsSummary({
  subtotal,
  discount,
  taxAmount,
  chargeLines = [],
  shippingFee,
  amountPaid,
  creditApplied,
  advanceApplied,
  balanceDue,
  total,
  paid,
  isDraft = false,
  itemCount,
  accountBlock = [],
  customerId,
}: InvoiceTotalsSummaryProps) {
  return (
    <div className="w-72 space-y-1.5 text-sm">
      {itemCount !== undefined && (
        <div className="flex justify-between gap-3 py-0.5" data-testid="invoice-item-count">
          <span className="text-navy/70">Items</span>
          <span className="text-right tabular-nums text-navy">{itemCount}</span>
        </div>
      )}
      <div className="flex justify-between py-0.5">
        <span className="text-navy/70">Subtotal</span>
        <span className="money text-navy">{fmt(subtotal)}</span>
      </div>
      {discount > 0 && (
        <div className="flex justify-between py-0.5 text-success">
          <span>Discount</span>
          <span className="money">-{fmt(discount)}</span>
        </div>
      )}
      {taxAmount > 0 && (
        <div className="flex justify-between py-0.5">
          <span className="text-navy/70">Tax</span>
          <span className="money text-navy">{fmt(taxAmount)}</span>
        </div>
      )}
      {chargeLines.map((c) => (
        <div
          key={c.key}
          className="flex justify-between py-0.5"
          data-testid={`invoice-charge-${c.key}`}
        >
          <span className="text-navy/70">{c.label}</span>
          <span className="money text-navy">{fmt(c.amount)}</span>
        </div>
      ))}
      {shippingFee > 0 && (
        <div className="flex justify-between py-0.5">
          <span className="text-navy/70">Shipping</span>
          <span className="money text-navy">{fmt(shippingFee)}</span>
        </div>
      )}
      {/* B421: show "Payments received" whenever ANY confirmed payment
          activity exists, even $0 cash — a credit/advance-only invoice must
          say explicitly that no cash came in, not just omit the cash line
          and leave the balance reduction unexplained. */}
      {(amountPaid > 0 || creditApplied > 0 || advanceApplied > 0) && (
        <div className="flex justify-between py-0.5 text-success">
          <span>Payments received</span>
          <span className="money">-{fmt(amountPaid)}</span>
        </div>
      )}
      {/* A credit note or advance reduces the balance but is never cash
          received — neutral styling, never text-success. */}
      {creditApplied > 0 && (
        <div className="flex justify-between py-0.5 text-navy/70">
          <span>Credits applied</span>
          <span className="money">-{fmt(creditApplied)}</span>
        </div>
      )}
      {advanceApplied > 0 && (
        <div className="flex justify-between py-0.5 text-navy/70">
          <span>Advance applied</span>
          <span className="money">-{fmt(advanceApplied)}</span>
        </div>
      )}
      {total !== undefined && (
        <div className="flex justify-between py-0.5 font-semibold text-navy">
          <span>Total</span>
          <span className="money">{fmt(total)}</span>
        </div>
      )}
      {paid !== undefined && (
        <div className="flex justify-between py-0.5">
          <span className="text-navy/70">Paid</span>
          <span className="money text-navy">{fmt(paid)}</span>
        </div>
      )}
      {balanceDue !== undefined && (
        <div
          className={cn(
            "mt-1.5 flex items-center justify-between border-t border-navy pt-2.5 text-base font-semibold",
            isDraft ? "text-navy" : balanceDue > 0 ? "text-danger" : "text-success",
          )}
        >
          <span>Balance due</span>
          <span className="money">{fmt(balanceDue)}</span>
        </div>
      )}
      <StaffAccountRows rows={accountBlock} isDraft={isDraft} customerId={customerId} />
    </div>
  );
}

/** SA-1197: the customer's open balance, smaller and neutral so Balance due stays the one big figure. */
export function StaffAccountRows({
  rows = [],
  isDraft,
  customerId,
}: {
  rows?: ReadonlyArray<InvoiceAccountRow>;
  isDraft: boolean;
  customerId: InvoiceTotalsSummaryProps["customerId"];
}) {
  return (
    <InvoiceAccountRows
      // W-2859: a draft's figure already counts this invoice; the label says so, the amount is the server's
      rows={rows.map((r) =>
        isDraft && (r.kind === "openBalance" || r.kind === "openBalanceOn")
          ? { ...r, label: "Open balance with this invoice" }
          : r,
      )}
      figure={(row, node) =>
        TAPS.has(row.kind) ? (
          // A DRAFT's block is a forecast the statement does not hold yet (C15): plain, never a tap to other cents.
          <OpenBalanceButton customerId={customerId} unavailable={isDraft} chevron>
            {node}
          </OpenBalanceButton>
        ) : (
          node
        )
      }
    />
  );
}
