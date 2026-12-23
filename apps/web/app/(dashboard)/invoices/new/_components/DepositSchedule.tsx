"use client";

import { cn } from "@routeflow/ui/web";
import { Plus } from "lucide-react";
import { DecimalInput } from "@/components/MoneyInput";

/**
 * Deposit schedule — deliberately minimal (Tier 1): a percent of the total due by a separate date, e.g. "50% up front,
 * 50% after Net 60". The dollar amount is always derived server-side from depositPercent × total, never stored.
 * Standalone invoices only — a "new sale" posts through CreateSaleDto, which has no deposit fields. State, validation
 * and the payload stay with the page (use-default-deposit.ts).
 */
export function DepositSchedule({
  depositOpen,
  depositPercent,
  depositDueDate,
  errors,
  setDepositPercent,
  setDepositDueDate,
  setDepositOpen,
  removeDeposit,
}: {
  depositOpen: boolean;
  depositPercent: number | null;
  depositDueDate: string;
  errors: Record<string, string>;
  setDepositPercent: (percent: number | null) => void;
  setDepositDueDate: (date: string) => void;
  setDepositOpen: (open: boolean) => void;
  removeDeposit: () => void;
}) {
  return depositOpen ? (
    <div className="space-y-2 rounded-lg border border-surface-border bg-surface-raised p-3">
      <div className="grid grid-cols-2 gap-4">
        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy/80">Deposit %</label>
          <DecimalInput
            decimals={2}
            max={99.99}
            value={depositPercent}
            onChange={setDepositPercent}
            className={cn(
              "h-10 w-full rounded-lg border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500",
              errors.depositPercent ? "border-danger" : "border-surface-border",
            )}
          />
          {errors.depositPercent && (
            <p className="mt-1 text-xs text-danger">{errors.depositPercent}</p>
          )}
        </div>
        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy/80">Deposit due date</label>
          <input
            type="date"
            value={depositDueDate}
            aria-describedby="deposit-date-unused"
            onChange={(e) => setDepositDueDate(e.target.value)}
            className={cn(
              "h-10 w-full rounded-lg border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500",
              errors.depositDueDate ? "border-danger" : "border-surface-border",
            )}
          />
          {errors.depositDueDate && (
            <p className="mt-1 text-xs text-danger">{errors.depositDueDate}</p>
          )}
          {depositPercent === 0 && depositDueDate && (
            <p id="deposit-date-unused" className="mt-1 text-xs text-navy/70">
              No deposit, so this date isn&apos;t saved.
            </p>
          )}
        </div>
      </div>
      <button
        type="button"
        onClick={removeDeposit}
        className="text-xs font-medium text-navy/50 hover:text-danger transition-colors"
      >
        Remove deposit
      </button>
    </div>
  ) : (
    <button
      type="button"
      onClick={() => setDepositOpen(true)}
      className="flex items-center gap-1.5 text-sm font-medium text-brand-500 hover:text-brand-600 transition-colors"
    >
      <Plus className="h-4 w-4" />
      Add deposit
    </button>
  );
}
