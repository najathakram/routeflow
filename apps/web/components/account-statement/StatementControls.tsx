"use client";

import * as React from "react";
import type { StatementKind, StatementOptions, StatementViewDto } from "@routeflow/types";
import { Button, Input, cn } from "@routeflow/ui/web";
import { fmt, fmtCalendarDate } from "@/lib/formatting";
import { sectionTitle } from "@/lib/account-statement-display";

/** W-1990: what the controls hold. Each kind keeps its own days, so switching back and forth loses nothing. */
export interface StatementControlState {
  kind: StatementKind;
  asOf?: string;
  from?: string;
  to?: string;
}

export const DEFAULT_CONTROLS: StatementControlState = { kind: "OPEN" };

/** The ONE options object: the sheet's read, Print and Email all take it. An untouched sheet is `{}` (today's open balance). */
export function optionsOf(s: StatementControlState): StatementOptions {
  if (s.kind === "ACTIVITY")
    return { kind: "ACTIVITY", ...(s.from && { from: s.from }), ...(s.to && { to: s.to }) };
  return s.asOf ? { asOf: s.asOf } : {};
}

/** The field's own limit (no day after the tenant's today); the server still refuses and its words show too. */
export function futureDayProblem(
  s: StatementControlState,
  today: string | undefined,
): string | null {
  if (!today) return null;
  const last = s.kind === "ACTIVITY" ? s.to : s.asOf;
  return last && last > today ? "The date can't be after today." : null;
}

const KINDS: { kind: StatementKind; label: string }[] = [
  { kind: "OPEN", label: "Open balance" },
  { kind: "ACTIVITY", label: "Activity" },
];

export function StatementControls({
  state,
  onChange,
  today,
  shown,
  problem,
  problemOn,
}: {
  state: StatementControlState;
  onChange: (s: StatementControlState) => void;
  /** the tenant's today, from the last read */
  today?: string;
  /** the days the server resolved (period defaults), shown while a field is untouched */
  shown?: StatementViewDto;
  problem: string | null;
  /** a period too long or inverted is the From field's; every other refusal is the end day's */
  problemOn: "from" | "to";
}) {
  const set = (patch: Partial<StatementControlState>) => onChange({ ...state, ...patch });
  const isDefault = !state.asOf && !state.from && !state.to && state.kind === "OPEN";
  return (
    <div className="mb-4 space-y-3" data-testid="statement-controls">
      <div role="group" aria-label="Statement type" className="flex flex-wrap gap-2">
        {KINDS.map((k) => (
          <Button
            key={k.kind}
            type="button"
            size="sm"
            variant={state.kind === k.kind ? "primary" : "secondary"}
            aria-pressed={state.kind === k.kind}
            onClick={() => set({ kind: k.kind })}
          >
            {k.label}
          </Button>
        ))}
        {!isDefault && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="statement-reset"
            onClick={() => onChange(DEFAULT_CONTROLS)}
          >
            Reset to Open balance, today
          </Button>
        )}
      </div>
      {state.kind === "OPEN" ? (
        <Input
          type="date"
          label="As of"
          max={today}
          value={state.asOf ?? today ?? ""}
          error={problem ?? undefined}
          onChange={(e) => set({ asOf: e.target.value })}
        />
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Input
            type="date"
            label="From"
            max={today}
            value={state.from ?? shown?.from ?? ""}
            error={problemOn === "from" ? (problem ?? undefined) : undefined}
            onChange={(e) => set({ from: e.target.value })}
          />
          <Input
            type="date"
            label="To"
            max={today}
            value={state.to ?? shown?.to ?? ""}
            error={problemOn === "to" ? (problem ?? undefined) : undefined}
            onChange={(e) => set({ to: e.target.value })}
          />
        </div>
      )}
    </div>
  );
}

function Line({
  label,
  value,
  minus,
  danger,
}: {
  label: string;
  value: number;
  minus?: boolean;
  danger?: boolean;
}) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-sm">
      <dt className="text-navy/70">{label}</dt>
      <dd className={cn("font-medium tabular-nums", danger ? "text-danger" : "text-navy")}>
        {minus && value > 0 ? `-${fmt(value)}` : fmt(value)}
      </dd>
    </div>
  );
}

/** The grouped view (options set): every total is the server's; nothing here adds a row up. */
export function StatementViewBody({
  customer,
  view,
  creditAvailable,
  today,
  linkInvoice,
}: {
  customer: string;
  view: StatementViewDto;
  /** the document's credit on account, as of `today` (never taken off the balance) */
  creditAvailable: number;
  today: string;
  linkInvoice: (id: string, number: string) => React.ReactNode;
}) {
  const period =
    view.kind === "ACTIVITY" && view.from && view.to
      ? `${fmtCalendarDate(view.from)} to ${fmtCalendarDate(view.to)}`
      : `As of ${view.asOf ? fmtCalendarDate(view.asOf) : ""}`;
  return (
    <div className="space-y-5" data-testid="account-statement-view">
      <p className="text-sm text-navy/70" data-testid="account-statement-subtitle">
        {customer} · {period}
      </p>
      <dl className="space-y-1.5 rounded-lg border border-surface-border px-4 py-3">
        {view.ledger && <Line label="Opening balance" value={view.ledger.opening} />}
        {view.ledger && <Line label="Invoiced" value={view.ledger.charges} />}
        {view.ledger && <Line label="Payments" value={view.ledger.payments} minus />}
        {view.ledger && <Line label="Credits" value={view.ledger.credits} minus />}
        {view.ledger && view.ledger.adjustments.returnedPayments > 0 && (
          <Line label="Returned payments" value={view.ledger.adjustments.returnedPayments} />
        )}
        {view.ledger && view.ledger.adjustments.writtenOff > 0 && (
          <Line
            label="Written off or marked paid"
            value={view.ledger.adjustments.writtenOff}
            minus
          />
        )}
        {view.ledger && view.ledger.adjustments.writeOffsTakenBack > 0 && (
          <Line label="Write-offs taken back" value={view.ledger.adjustments.writeOffsTakenBack} />
        )}
        {view.ledger && view.ledger.adjustments.overpaid > 0 && (
          <Line label="Overpaid" value={view.ledger.adjustments.overpaid} />
        )}
        <div className="flex items-baseline justify-between gap-3">
          <dt className="text-sm font-semibold text-navy">
            {view.ledger ? "Closing balance" : "Open balance"}
          </dt>
          <dd
            className={cn(
              "text-xl font-bold tabular-nums",
              view.totalDue > 0 ? "text-danger" : "text-success",
            )}
            data-testid="account-statement-open-balance"
          >
            {fmt(view.ledger ? view.ledger.closing : view.totalDue)}
          </dd>
        </div>
      </dl>
      {(view.overdue > 0 || creditAvailable > 0) && (
        <dl className="space-y-1.5 rounded-lg border border-surface-border px-4 py-3">
          {view.overdue > 0 && <Line label="Overdue" value={view.overdue} danger />}
          {creditAvailable > 0 && (
            <Line
              label={`Credit on account on ${fmtCalendarDate(today)}`}
              value={creditAvailable}
            />
          )}
        </dl>
      )}
      {view.sections.length === 0 && (
        <p className="text-sm text-navy/70" data-testid="account-statement-none">
          {view.kind === "ACTIVITY" ? "No invoices in this period." : "No open invoices"}
        </p>
      )}
      {view.sections.map((s) => (
        <section
          key={s.key}
          aria-label={sectionTitle(s.key, view.from, view.grouping)}
          data-testid="statement-section"
        >
          <h3 className="mb-1 text-sm font-semibold text-navy">
            {sectionTitle(s.key, view.from, view.grouping)}
          </h3>
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left font-semibold uppercase tracking-wider text-navy/70">
                <th scope="col" className="py-1 pr-2">
                  Invoice
                </th>
                <th scope="col" className="px-1 py-1 text-right">
                  Total
                </th>
                <th scope="col" className="px-1 py-1 text-right">
                  Paid
                </th>
                <th scope="col" className="py-1 pl-1 text-right">
                  Unpaid
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-surface-border">
              {s.rows.map((r) => (
                <tr key={r.invoiceId}>
                  <td className="py-1.5 pr-2">{linkInvoice(r.invoiceId, r.invoiceNumber)}</td>
                  <td className="px-1 py-1.5 text-right tabular-nums">{fmt(r.total)}</td>
                  <td className="px-1 py-1.5 text-right tabular-nums">{fmt(r.paidShown)}</td>
                  <td className="py-1.5 pl-1 text-right font-semibold tabular-nums">
                    {fmt(r.balance)}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t border-surface-border font-bold" data-testid="section-totals">
                <th scope="row" className="py-1.5 pr-2 text-left">
                  Total
                </th>
                <td className="px-1 py-1.5 text-right tabular-nums">{fmt(s.totals.original)}</td>
                <td className="px-1 py-1.5 text-right tabular-nums">{fmt(s.totals.paid)}</td>
                <td className="py-1.5 pl-1 text-right tabular-nums">{fmt(s.totals.remaining)}</td>
              </tr>
            </tfoot>
          </table>
        </section>
      ))}
    </div>
  );
}
