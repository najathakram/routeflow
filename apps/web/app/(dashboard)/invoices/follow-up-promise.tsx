"use client";

import * as React from "react";
import { Button, useToast } from "@routeflow/ui/web";
import type { FollowUpRow } from "@routeflow/types/api/follow-up";
import { useClearPromise, useRecordPromise } from "@/lib/api/follow-up";
import { fmt, fmtCalendarDate } from "@/lib/formatting";
import { WriteButton } from "@/lib/read-only-gate";

/** W-1983: the missed promise on a Follow up row, on one line (shown beside the owed amount). */
export function PromiseLine({ promise }: { promise: FollowUpRow["promise"] }) {
  if (!promise) return null;
  return (
    <div className="text-xs text-red-700">{`Promise missed: ${fmt(promise.amount)} for ${fmtCalendarDate(promise.date)}`}</div>
  );
}

/** W-1983: record a promise to pay (amount + date) or clear the missed one. The server holds the row off the list until the date. */
export function FollowUpPromise({
  invoiceId,
  invoiceNumber,
  promise,
  balanceDue,
}: {
  invoiceId: string;
  invoiceNumber: string | null;
  promise: FollowUpRow["promise"];
  balanceDue: number;
}) {
  const { toast } = useToast();
  const record = useRecordPromise();
  const clear = useClearPromise();
  const [open, setOpen] = React.useState(false);
  const [amount, setAmount] = React.useState(String(balanceDue));
  const [date, setDate] = React.useState("");
  const label = invoiceNumber ?? "invoice";
  return (
    <>
      <WriteButton
        variant="secondary"
        size="sm"
        aria-label={`Promise to pay for ${label}`}
        onClick={() => setOpen((o) => !o)}
      >
        Promise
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
          className="mt-2 flex flex-wrap items-end gap-2 text-left"
          onSubmit={(e) => {
            e.preventDefault();
            record.mutate(
              { invoiceId, amount: Number(amount), date },
              {
                onSuccess: () => {
                  setOpen(false);
                  toast({ title: "Promise saved.", variant: "success" });
                },
              },
            );
          }}
        >
          <label className="text-xs">
            Amount
            <input
              type="number"
              min="0.01"
              step="0.01"
              required
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              className="block h-9 w-28 rounded border border-surface-border px-2 text-sm"
            />
          </label>
          <label className="text-xs">
            Pays by
            <input
              type="date"
              required
              value={date}
              onChange={(e) => setDate(e.target.value)}
              className="block h-9 rounded border border-surface-border px-2 text-sm"
            />
          </label>
          <Button type="submit" size="sm" disabled={record.isPending}>
            Save promise
          </Button>
        </form>
      )}
    </>
  );
}
