"use client";

import * as React from "react";
import { Button, Card, cn } from "@routeflow/ui/web";
import { OpenBalanceButton } from "@/components/account-statement/OpenBalanceButton";
import { STATEMENT_COPY } from "@/lib/account-statement-display";
import { useCounterCustomerCredit } from "@/lib/api/counter-customer-credit";
import type { CustomerStatement } from "@/lib/api/customers";
import { STATEMENT_UNAVAILABLE, statementMoney } from "@/lib/customer-statement-display";
import { fmt, fmtCalendarDate } from "@/lib/formatting";

/**
 * W-1467: the Profile tab's one "Money" card. Every figure is the server's (`statementMoney`: a failed or loading read is
 * an em dash, never $0.00); nothing is added or netted here. Terms read their own state from the counter-credit view.
 */
export function CustomerMoneyOverview({
  customerId,
  statement,
  statementFailed,
  onViewInvoices,
}: {
  customerId: string;
  statement: CustomerStatement | undefined;
  statementFailed: boolean;
  onViewInvoices: () => void;
}) {
  const { view } = useCounterCustomerCredit(customerId);
  const money = (pick: (s: CustomerStatement) => number | null | undefined) =>
    statementMoney(statement, statementFailed, pick, fmt);
  const unavailable = statementFailed || !statement;

  const dueSoon = unavailable ? undefined : statement.dueSoon;
  const dueLabel = dueSoon ? `Due in the next ${dueSoon.windowDays} days` : "Due soon";
  const dueCaption = !dueSoon
    ? STATEMENT_UNAVAILABLE
    : dueSoon.count > 0
      ? `${dueSoon.count} ${dueSoon.count === 1 ? "invoice" : "invoices"} · next ${fmtCalendarDate(dueSoon.nextDueDate)}`
      : "Nothing due";

  const t = view.terms;
  const termsValue =
    t.state === "loading" ? "…" : t.state === "failed" ? STATEMENT_UNAVAILABLE : null;

  return (
    <Card title="Money">
      <div className="grid grid-cols-1 gap-x-6 gap-y-5 sm:grid-cols-2 lg:grid-cols-5">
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
          <p className="text-xs text-navy/70">
            Credit notes {money((x) => x.availableCredit)} · Advances{" "}
            {money((x) => x.advanceBalance)}
          </p>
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
