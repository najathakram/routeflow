"use client";

import * as React from "react";
import {
  API_ERROR_CODES,
  SELECTABLE_PAYMENT_METHODS,
  PAYMENT_METHOD_LABELS,
} from "@routeflow/types";
import type { SelectablePaymentMethod } from "@routeflow/types";
import { Button, Modal, useToast } from "@routeflow/ui/web";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { fmt } from "@/lib/formatting";
import { usePayOutRefund, type PayOutBody } from "@/lib/api/refunds";

const FIELD =
  "h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500";
const LABEL = "mb-1.5 block text-sm font-medium text-navy/80";

/** The till is closed for the day: a payout has no "record it with today's date" way out, so it says its own sentence. */
const PAYOUT_DAY_CLOSED_COPY =
  "This day is closed, so the money can't be paid out now. Try again tomorrow.";

function errorCode(err: unknown): string {
  const code = (err as { response?: { data?: { code?: unknown } } })?.response?.data?.code;
  return typeof code === "string" ? code : "";
}

/**
 * SA-1552 PR3b: ONE sheet to pay a customer's available advance or credit memo out (owner 12-14 Q1: staff pays at once, no
 * approval step is shown). The amount starts at what is available and can never go above it. The Idempotency-Key is made
 * when the sheet opens, so a double click sends once and a retry after a lost answer repeats, never pays twice.
 */
export function RefundCreditSheet({
  open,
  onClose,
  source,
}: {
  open: boolean;
  onClose: () => void;
  source: Omit<PayOutBody, "amount" | "tender" | "reference" | "note"> & {
    available: number;
    customerName: string;
  };
}) {
  const { toast } = useToast();
  const pay = usePayOutRefund();
  const key = React.useRef("");
  const sent = React.useRef(false); // a second click before React re-renders the disabled button
  const [amount, setAmount] = React.useState("");
  const [tender, setTender] = React.useState<SelectablePaymentMethod>("CASH");
  const [reference, setReference] = React.useState("");
  const [note, setNote] = React.useState("");
  React.useEffect(() => {
    if (!open) return;
    key.current = crypto.randomUUID();
    sent.current = false;
    setAmount(source.available.toFixed(2));
    setTender("CASH");
    setReference("");
    setNote("");
  }, [open, source.available]);

  const value = Number(amount);
  const cents = Math.round(value * 100);
  const validAmount =
    amount !== "" &&
    cents > 0 &&
    Math.abs(value * 100 - cents) < 1e-6 &&
    cents <= Math.round(source.available * 100);
  const needsReference = tender !== "CASH";
  const ready = validAmount && (!needsReference || reference.trim() !== "");

  const submit = () => {
    if (!ready || sent.current) return;
    sent.current = true;
    const { available: _a, customerName: _n, ...ids } = source;
    pay.mutate(
      {
        idempotencyKey: key.current,
        body: {
          ...ids,
          amount: cents / 100,
          tender,
          ...(reference.trim() ? { reference: reference.trim() } : {}),
          ...(note.trim() ? { note: note.trim() } : {}),
        },
      },
      {
        onSuccess: () => {
          onClose();
          toast({
            title: `Paid ${fmt(cents / 100)} to ${source.customerName}.`,
            variant: "success",
          });
        },
        onError: (err) => {
          sent.current = false; // a retry on the same sheet repeats the same key
          const status = (err as { response?: { status?: number } })?.response?.status;
          toast({
            title: "Couldn't pay this out",
            description:
              errorCode(err) === API_ERROR_CODES.COUNTER_SALE_DAY_CLOSED
                ? PAYOUT_DAY_CLOSED_COPY
                : genericToastCopy(err),
            variant: "error",
          });
          // A 409 means the numbers moved: the lists reload (onSettled) and the sheet closes so the next open starts fresh.
          if (status === 409) onClose();
        },
      },
    );
  };

  return (
    <Modal
      open={open}
      onClose={pay.isPending ? () => undefined : onClose}
      title="Refund"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={pay.isPending}>
            Cancel
          </Button>
          <Button onClick={submit} loading={pay.isPending} disabled={!ready}>
            {validAmount ? `Pay ${fmt(cents / 100)} to ${source.customerName}` : "Pay"}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <p className="text-sm text-navy/70">
          {fmt(source.available)} is available for {source.customerName}. This is final. To take it
          back, create a new invoice.
        </p>
        <div>
          <label htmlFor="refund-amount" className={LABEL}>
            Amount ($)
          </label>
          <input
            id="refund-amount"
            type="number"
            inputMode="decimal"
            step="0.01"
            min="0.01"
            max={source.available}
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            className={FIELD}
          />
          {amount !== "" && !validAmount && (
            <p role="alert" className="mt-1 text-xs text-danger">
              Enter an amount up to {fmt(source.available)}, in dollars and cents.
            </p>
          )}
        </div>
        <div>
          <label htmlFor="refund-tender" className={LABEL}>
            Pay by
          </label>
          <select
            id="refund-tender"
            value={tender}
            onChange={(e) => setTender(e.target.value as SelectablePaymentMethod)}
            className={FIELD}
          >
            {SELECTABLE_PAYMENT_METHODS.map((m) => (
              <option key={m} value={m}>
                {PAYMENT_METHOD_LABELS[m]}
              </option>
            ))}
          </select>
        </div>
        {needsReference && (
          <div>
            <label htmlFor="refund-reference" className={LABEL}>
              Check number or transfer reference
            </label>
            <input
              id="refund-reference"
              type="text"
              maxLength={120}
              value={reference}
              onChange={(e) => setReference(e.target.value)}
              className={FIELD}
            />
          </div>
        )}
        <div>
          <label htmlFor="refund-note" className={LABEL}>
            Note (optional)
          </label>
          <textarea
            id="refund-note"
            rows={2}
            maxLength={500}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            className="w-full resize-none rounded-lg border border-surface-border bg-white px-3 py-2 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
        </div>
      </div>
    </Modal>
  );
}
