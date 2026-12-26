"use client";

import * as React from "react";
import Link from "next/link";
import { Button, Card, cn } from "@routeflow/ui/web";
import { OpenBalanceButton } from "@/components/account-statement/OpenBalanceButton";
import { STATEMENT_COPY } from "@/lib/account-statement-display";
import { useCounterCustomerCredit } from "@/lib/api/counter-customer-credit";
import type { CustomerStatement } from "@/lib/api/customers";
import { STATEMENT_UNAVAILABLE, statementMoney } from "@/lib/customer-statement-display";
import { fmt, fmtCalendarDate, fmtDate } from "@/lib/formatting";

/**
 * W-1467: the Profile tab's one "Money" card. Every figure is the server's (`statementMoney`: a failed or loading read is
 * an em dash, never $0.00); nothing is added or netted here. Terms read their own state from the counter-credit view.
 */
export function CustomerMoneyOverview({
  customerId,
  statement,
  statementFailed,
  onViewInvoices,
  onViewBilling,
  refund,
}: {
  customerId: string;
  statement: CustomerStatement | undefined;
  statementFailed: boolean;
  onViewInvoices: () => void;
  onViewBilling: () => void;
  /** SA-1552 PR5: the Refund button (absent unless staff may refund an advance) and the credit memo pointer. */
  refund?: { label: string; onClick?: () => void; memoNote: boolean };
}) {
  const { view } = useCounterCustomerCredit(customerId);
  const money = (pick: (s: CustomerStatement) => number | null | undefined) =>
    statementMoney(statement, statementFailed, pick, fmt);
  const unavailable = statementFailed || !statement;

  const dueSoon = unavailable ? undefined : statement.dueSoon;
  const dueLabel = dueSoon ? `Due within ${dueSoon.windowDays} days` : "Due soon";
  const dueCaption = !dueSoon
    ? STATEMENT_UNAVAILABLE
    : dueSoon.count > 0
      ? `${dueSoon.count} ${dueSoon.count === 1 ? "invoice" : "invoices"} · next ${fmtCalendarDate(dueSoon.nextDueDate)}`
      : "Nothing due";

  const recent = unavailable ? [] : statement.transactions.slice(0, 5);

  const t = view.terms;
  const termsValue =
    t.state === "loading" ? "…" : t.state === "failed" ? STATEMENT_UNAVAILABLE : null;

  return (
    <Card title="Money">
      <div className="grid grid-cols-1 gap-x-6 gap-y-5 sm:grid-cols-2 lg:grid-cols-4">
        <Tile label="Open balance">
          <span
            className={cn(
              "text-xl font-semibold",
              (statement?.outstandingAmount ?? 0) > 0 ? "text-danger" : "text-navy",
            )}
          >
            <OpenBalanceButton
              customerId={customerId}
              unavailable={unavailable}
              chevron
              hint={STATEMENT_COPY.viewStatement}
            >
              {money((x) => x.outstandingAmount)}
            </OpenBalanceButton>
          </span>
        </Tile>

        <Tile label="Overdue">
          <Figure danger={(statement?.overdueAmount ?? 0) > 0}>
            {money((x) => x.overdueAmount)}
          </Figure>
          {!unavailable && statement.overdueAmount > 0 && <ViewInvoices onClick={onViewInvoices} />}
        </Tile>

        <Tile label={dueLabel}>
          <Figure>{money((x) => x.dueSoon?.balance)}</Figure>
          <p className="text-xs text-navy/70">{dueCaption}</p>
          {dueSoon && dueSoon.count > 0 && <ViewInvoices onClick={onViewInvoices} />}
        </Tile>

        <Tile label="Total credit">
          <Figure>{money((x) => x.creditTotal)}</Figure>
          {/* W-1473 C5: the four buckets of the total, each the server's figure; a zero reads $0.00. */}
          <p className="text-xs text-navy/70">
            Credit from returns {money((x) => x.noteReturnCredit)}
          </p>
          <p className="text-xs text-navy/70">
            Other adjustments {money((x) => x.noteOtherAdjustments)}
          </p>
          <p className="text-xs text-navy/70">
            Kept from overpayments {money((x) => x.advancesFromOverpayment)}
          </p>
          <p className="text-xs text-navy/70">Paid in advance {money((x) => x.advancesPrepaid)}</p>
          {/* W-1473 C5 (ruling B): NOT spendable and not in the total above; the server's figure, shown only above 0. */}
          {refund?.onClick && !unavailable && (statement.creditTotal ?? 0) > 0 && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="mt-1"
              onClick={refund.onClick}
            >
              {refund.label}
            </Button>
          )}
          {refund?.memoNote && (
            <p className="mt-1 text-xs text-navy/70">
              Credit memos are refunded from each memo&apos;s page.{" "}
              <Link href="/credit-notes" className="underline">
                View credit memos
              </Link>
            </p>
          )}
          {(statement?.frozenByBouncedCheck ?? 0) > 0 && (
            <p
              data-testid="credit-frozen"
              className="mt-1 border-t border-navy/10 pt-1 text-xs font-medium text-amber-700"
            >
              Frozen: check returned {money((x) => x.frozenByBouncedCheck)}
            </p>
          )}
        </Tile>

        <Tile label="Total invoiced">
          <Figure>{money((x) => x.lifetimeInvoiced)}</Figure>
        </Tile>

        <Tile label="Payments received">
          <Figure>{money((x) => x.lifetimeReceived)}</Figure>
        </Tile>

        <Tile label="Terms">
          {termsValue !== null ? (
            <Figure>{termsValue}</Figure>
          ) : t.state === "ready" && t.value ? (
            <>
              <Figure>{t.value.text}</Figure>
              {t.value.isDefault && <p className="text-xs text-navy/70">business default</p>}
            </>
          ) : (
            <Figure>Not set</Figure>
          )}
        </Tile>
      </div>

      <div className="mt-6 space-y-2 border-t border-surface-border pt-4">
        <p className="text-sm font-medium text-navy">Recent transactions</p>
        {unavailable ? (
          <p className="text-sm text-navy/70">{STATEMENT_UNAVAILABLE}</p>
        ) : recent.length === 0 ? (
          <p className="text-sm text-navy/70">No transactions yet</p>
        ) : (
          <ul aria-label="Recent transactions" className="divide-y divide-surface-border">
            {recent.map((tx) => (
              <li key={tx.id} className="flex items-center justify-between gap-4 py-2 text-sm">
                <span className="w-28 shrink-0 text-xs text-navy/70 max-sm:w-20">
                  {fmtDate(tx.date)}
                </span>
                {/* W-2964: wraps on a phone, where the ellipsis cut every invoice number to the same start. */}
                <span className="min-w-0 flex-1 text-navy max-sm:break-words sm:truncate">
                  {tx.type === "INVOICE" ? (
                    <Link href={`/invoices/${tx.id}`} className="underline">
                      {tx.description}
                    </Link>
                  ) : (
                    tx.description
                  )}
                </span>
                {tx.status === "VOID" && (
                  <span className="shrink-0 text-xs text-navy/70">Void</span>
                )}
                <span
                  className={cn(
                    "font-medium",
                    tx.status === "VOID" ? "text-navy/70 line-through" : "text-navy",
                  )}
                >
                  {fmt(Math.abs(tx.amount))}
                </span>
              </li>
            ))}
          </ul>
        )}
        <Button type="button" variant="link" size="sm" onClick={onViewBilling}>
          View all in Billing
        </Button>
      </div>
    </Card>
  );
}

function Tile({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <p className="text-sm text-navy/70">{label}</p>
      {children}
    </div>
  );
}

function Figure({ danger, children }: { danger?: boolean; children: React.ReactNode }) {
  return (
    <p className={cn("text-xl font-semibold", danger ? "text-danger" : "text-navy")}>{children}</p>
  );
}

function ViewInvoices({ onClick }: { onClick: () => void }) {
  return (
    <Button type="button" variant="link" size="sm" onClick={onClick}>
      View invoices
    </Button>
  );
}
