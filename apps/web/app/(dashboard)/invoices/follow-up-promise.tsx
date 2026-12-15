"use client";

import * as React from "react";
import { Button, useToast } from "@routeflow/ui/web";
import type { FollowUpRow } from "@routeflow/types/api/follow-up";
import { useClearPromise, useRecordPromise } from "@/lib/api/follow-up";
import { fmt, fmtCalendarDate } from "@/lib/formatting";
import { WriteButton } from "@/lib/read-only-gate";

/** W-1983: the promise on a Follow up row, on one line beside the owed amount (live: Promised; past its date: missed). */
export function PromiseLine({ promise }: { promise: FollowUpRow["promise"] }) {
  if (!promise) return null;
  const text = promise.missed
    ? `Promise missed: ${fmt(promise.amount)} for ${fmtCalendarDate(promise.date)}`
    : `Promised ${fmt(promise.amount)} for ${fmtCalendarDate(promise.date)}`;
  return (
    <div className={promise.missed ? "text-xs text-red-700" : "text-xs text-navy/70"}>{text}</div>
  );
}

/** One year after a calendar day: the latest promise date (the server refuses the same range). */
function latestDay(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y + 1, m - 1, d)).toISOString().slice(0, 10);
}

/** W-1983: record, change or clear a promise to pay. The server holds the row off the Overdue list until the date. */
export function FollowUpPromise({
  invoiceId,
  invoiceNumber,
  promise,
  balanceDue,
  tenantDay,
}: {
  invoiceId: string;
  invoiceNumber: string | null;
  promise: FollowUpRow["promise"];
  balanceDue: number;
  tenantDay: string | undefined;
}) {
  const { toast } = useToast();
  const record = useRecordPromise();
  const clear = useClearPromise();
  const [open, setOpen] = React.useState(false);
  const [amount, setAmount] = React.useState(String(promise?.amount ?? balanceDue));
  const [date, setDate] = React.useState(promise?.date ?? "");
  const [dateError, setDateError] = React.useState("");
  const amountRef = React.useRef<HTMLInputElement>(null);
  const label = invoiceNumber ?? "invoice";
  const formId = `promise-form-${invoiceId}`;
  const errorId = `promise-date-error-${invoiceId}`;
  React.useEffect(() => {
    if (open) amountRef.current?.focus();
  }, [open]);
  const over = Number(amount) > balanceDue;
  return (
    <>
      <WriteButton
        variant="secondary"
        size="sm"
        aria-label={`Promise to pay for ${label}`}
        aria-expanded={open}
        aria-controls={formId}
        onClick={() => setOpen((o) => !o)}
      >
        {promise ? "Change" : "Promise"}
      </WriteButton>
      {promise && (
        <WriteButton
          variant="secondary"
          size="sm"
          disabled={clear.isPending}
          aria-label={`Clear promise for ${label}`}
          onClick={() =>
            clear.mutate(invoiceId, { onSuccess: () => toast({ title: "Promise cleared." }) })
          }
        >
          Clear promise
        </WriteButton>
      )}
      {open && (
        <form
          id={formId}
          className="mt-2 flex flex-wrap items-end gap-2 text-left"
          onSubmit={(e) => {
            e.preventDefault();
            if (tenantDay && date < tenantDay) {
              return setDateError("Pick today or a later day.");
            }
            if (tenantDay && date > latestDay(tenantDay)) {
              return setDateError("Pick a day within the next year.");
            }
            setDateError("");
            record.mutate(
              { invoiceId, amount: Number(amount), date },
              {
                onSuccess: () => {
                  setOpen(false);
                  toast({
                    title: `Promise saved. This invoice is off the Overdue list until ${fmtCalendarDate(date)}, and comes back if unpaid.`,
                    variant: "success",
                  });
                  document.getElementById("follow-up-heading")?.focus();
                },
              },
            );
          }}
        >
          <label className="text-xs">
            Amount
            <input
              ref={amountRef}
              type="number"
              min="0.01"
              step="0.01"
              required
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              aria-describedby={over ? `${formId}-over` : undefined}
              className="block h-9 w-28 rounded border border-surface-border px-2 text-sm"
            />
            {over && (
              <span id={`${formId}-over`} role="status" className="block text-amber-700">
                {`More than the ${fmt(balanceDue)} owed.`}
              </span>
            )}
          </label>
          <label className="text-xs">
            Pays by
            <input
              type="date"
              required
              min={tenantDay}
              max={tenantDay ? latestDay(tenantDay) : undefined}
              value={date}
              onChange={(e) => setDate(e.target.value)}
              aria-invalid={dateError ? true : undefined}
              aria-describedby={dateError ? errorId : undefined}
              className="block h-9 w-40 rounded border border-surface-border px-2 text-sm"
            />
            {dateError && (
              <span id={errorId} role="alert" className="block text-red-700">
                {dateError}
              </span>
            )}
          </label>
          <Button type="submit" size="sm" disabled={record.isPending}>
            Save promise
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>
            Cancel
          </Button>
        </form>
      )}
    </>
  );
}
