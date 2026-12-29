"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronUp, ExternalLink } from "lucide-react";
import { Button, cn } from "@routeflow/ui/web";
import { fmt, fmtCalendarDate } from "@/lib/formatting";
import { useAuth } from "@/lib/auth-context";
import { useAccountStatement } from "@/lib/api/account-statement";
import { useCounterCustomerCredit } from "@/lib/api/counter-customer-credit";
import { COUNTER_CUSTOMER_LOAD_FAILED_COPY } from "@/lib/counter-customer-credit";
import { isStaffRole } from "@/lib/default-unit-line";
import { WriteButton } from "@/lib/read-only-gate";
import { CustomerRecordPaymentModal } from "@/components/CustomerRecordPaymentModal";
import { OpenBalanceButton } from "@/components/account-statement/OpenBalanceButton";

/** Shown instead of the figures when a read failed. The load-failed wording is the counter's, reused. */
export const ACCOUNT_STRIP_FAILED_COPY = "Couldn't load account info";
const COLLAPSED_ROWS = 5;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * Row 661 (Ask 1): what the picked customer owes, right under the customer on New order. It INFORMS and OFFERS and never
 * blocks (the tenant's credit-limit switch stays the only gate). B1587: the figure, the rows, the open count and the
 * overdue part all come from ONE read, the account statement (`GET /customers/:id/account-statement`, SA-1078), so they
 * agree by construction, a delivered unsent draft included (it is owed, so it is a row, labelled "Not sent yet"). This
 * component computes no amount (L-119); the counter's hook is read only for the credit limit and the over-limit figure.
 * Nothing renders without a customer. A failed read never shows $0.
 */
export function CustomerAccountStrip({
  customerId,
  customerName,
}: {
  customerId: string | null | undefined;
  customerName?: string;
}) {
  const id = customerId || null;
  const qc = useQueryClient();
  const { user } = useAuth();
  const canPay = isStaffRole(user?.role);
  const { view } = useCounterCustomerCredit(id);
  const acct = useAccountStatement(id, !!id);
  const [expanded, setExpanded] = React.useState(false);
  const [showAll, setShowAll] = React.useState(false);
  const [pay, setPay] = React.useState<{ focusInvoiceId?: string } | null>(null);

  if (!id) return null;

  const failed =
    view.openBalance.state === "failed" || view.creditLimit.state === "failed" || acct.isError;
  const loading =
    !failed &&
    (view.openBalance.state === "loading" || view.creditLimit.state === "loading" || !acct.data);

  const shell = "min-h-[2.25rem] rounded-lg border px-3 py-2 text-sm";

  if (failed) {
    return (
      <div
        role="status"
        data-testid="account-strip"
        className={cn(
          shell,
          "flex items-center justify-between gap-3 border-surface-border text-navy/70",
        )}
      >
        <span title={COUNTER_CUSTOMER_LOAD_FAILED_COPY}>{ACCOUNT_STRIP_FAILED_COPY}</span>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => {
            void qc.invalidateQueries({ queryKey: ["customers", id] });
          }}
        >
          Retry
        </Button>
      </div>
    );
  }
  if (loading || view.openBalance.state !== "ready" || view.creditLimit.state !== "ready") {
    return (
      <div
        role="status"
        data-testid="account-strip"
        className={cn(shell, "border-surface-border text-navy/60")}
      >
        Checking account…
      </div>
    );
  }

  // The statement's open invoices are uncapped, oldest first, with the server's own days late (0 on a not-sent draft).
  const rows = acct.data?.openInvoices ?? [];
  const overdueRows = rows.filter((r) => r.daysLate > 0);
  const overdueCount = overdueRows.length;
  const oldestLate = overdueRows.reduce((m, r) => Math.max(m, r.daysLate), 0);
  const owed = acct.data?.openBalance ?? 0;
  const overLimitBy = view.overLimitBy;
  const warn = overdueCount > 0 || overLimitBy > 0;
  const openCount = rows.length;
  const nothing = openCount === 0 && owed <= 0;
  // an opening balance with no open invoice: the amount alone, with nothing to expand.
  const listable = rows.length > 0;

  const parts: string[] = [`Owes ${fmt(owed)}`];
  if (openCount > 0) parts.push(`${openCount} open`);
  if (overdueCount > 0) {
    parts.push(
      oldestLate > 0
        ? `${overdueCount} overdue, oldest ${plural(oldestLate, "day", "days")}`
        : `${overdueCount} overdue`,
    );
  }
  if (overLimitBy > 0) parts.push(`${fmt(overLimitBy)} over limit`);

  const shown = showAll ? rows : rows.slice(0, COLLAPSED_ROWS);
  // ["customers", id] is a prefix of the account statement's key, so one invalidation refreshes the strip in place.
  const afterPayment = () => {
    void qc.invalidateQueries({ queryKey: ["customers", id] });
    void qc.invalidateQueries({ queryKey: ["invoices"] });
  };

  return (
    <div data-testid="account-strip" className="space-y-2">
      <div
        data-testid="account-strip-bar"
        data-tone={warn ? "warn" : "neutral"}
        className={cn(
          shell,
          "flex items-center justify-between gap-3",
          warn ? "border-amber-300 bg-amber-50 text-amber-900" : "border-surface-border text-navy",
        )}
      >
        {nothing ? (
          <p data-testid="account-strip-line" className="text-navy/60">
            No open invoices
          </p>
        ) : (
          <>
            <p data-testid="account-strip-line" className="font-medium">
              <OpenBalanceButton customerId={id} linkInvoices={false}>
                {parts[0]}
              </OpenBalanceButton>
              {parts.length > 1 ? ` · ${parts.slice(1).join(" · ")}` : ""}
            </p>
            {listable ? (
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => setExpanded((v) => !v)}
                className="inline-flex shrink-0 items-center gap-1 text-xs font-medium underline-offset-2 hover:underline"
              >
                {expanded ? "Hide" : "View"}
                {expanded ? (
                  <ChevronUp className="h-3.5 w-3.5" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5" />
                )}
              </button>
            ) : null}
          </>
        )}
      </div>

      {expanded && listable ? (
        <div className="rounded-lg border border-surface-border bg-white">
          <ul className="divide-y divide-surface-border">
            {shown.map((inv) => (
              <li
                key={inv.id}
                data-testid="account-strip-row"
                className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2 text-sm"
              >
                <span className="min-w-0 text-navy">
                  <span data-testid="account-strip-number" className="font-medium">
                    {inv.invoiceNumber}
                  </span>
                  <span className="text-navy/70">
                    {" · "}issued {fmtCalendarDate(inv.issueDate)}
                    {inv.notSentYet ? (
                      <>
                        {" · "}
                        <span>Not issued yet</span>
                      </>
                    ) : inv.daysLate > 0 ? (
                      <>
                        {" · "}
                        <span className="text-amber-800">
                          {plural(inv.daysLate, "day", "days")} overdue
                        </span>
                      </>
                    ) : null}
                    {" · "}
                    {fmt(inv.unpaid)} due
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-2">
                  {canPay && !inv.notSentYet ? (
                    <WriteButton
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() => setPay({ focusInvoiceId: inv.id })}
                    >
                      Mark paid
                    </WriteButton>
                  ) : null}
                  <a
                    href={`/invoices/${inv.id}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-xs font-medium text-brand-600 hover:underline"
                  >
                    Open
                    <ExternalLink className="h-3 w-3" aria-hidden />
                  </a>
                </span>
              </li>
            ))}
          </ul>
          <div className="flex items-center justify-between gap-3 border-t border-surface-border px-3 py-2">
            {!showAll && rows.length > COLLAPSED_ROWS ? (
              <button
                type="button"
                onClick={() => setShowAll(true)}
                className="text-xs font-medium text-brand-600 hover:underline"
              >
                {`Show all ${rows.length}`}
              </button>
            ) : (
              <span />
            )}
            {canPay ? (
              <WriteButton type="button" size="sm" onClick={() => setPay({})}>
                Record payment
              </WriteButton>
            ) : null}
          </div>
        </div>
      ) : null}

      {pay ? (
        <CustomerRecordPaymentModal
          customerId={id}
          customerName={customerName}
          focusInvoiceId={pay.focusInvoiceId}
          onClose={() => setPay(null)}
          onSuccess={afterPayment}
        />
      ) : null}
    </div>
  );
}
