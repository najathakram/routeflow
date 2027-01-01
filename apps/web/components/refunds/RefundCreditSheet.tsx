"use client";

import * as React from "react";
import {
  API_ERROR_CODES,
  SELECTABLE_PAYMENT_METHODS,
  PAYMENT_METHOD_LABELS,
} from "@routeflow/types";
import type { SelectablePaymentMethod } from "@routeflow/types";
import { isWholeCents, roundMoney } from "@routeflow/pricing";
import { Button, Modal, useToast } from "@routeflow/ui/web";
import { pressAgainCopy } from "@/lib/create-key";
import { outcomeUnknown } from "@/lib/credit-note-error-copy";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { fmt } from "@/lib/formatting";
import { usePayOutRefund, type PayOutBody } from "@/lib/api/refunds";

const FIELD =
  "h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500";
const LABEL = "mb-1.5 block text-sm font-medium text-navy/80";

/** The till is closed for the day: a payout has no "record it with today's date" way out, so it says its own sentence. */
const PAYOUT_DAY_CLOSED_COPY =
  "This day is closed, so this can't be refunded now. Try again tomorrow.";
/** The same key came back: an earlier send of this payout already landed (IDEMPOTENCY_KEY_CONFLICT is shared, so this copy stays here). */
const PAYOUT_ALREADY_RECORDED_COPY = "This refund was already recorded. Nothing more was refunded.";
const SHEET_CODE_COPY: Record<string, string> = {
  COUNTER_SALE_DAY_CLOSED: PAYOUT_DAY_CLOSED_COPY,
  IDEMPOTENCY_KEY_CONFLICT: PAYOUT_ALREADY_RECORDED_COPY,
  [API_ERROR_CODES.REFUND_NEEDS_PAID_INVOICE]:
    "This credit memo can't be refunded until its invoice is paid in full. Nothing was refunded. Apply it to an invoice instead.",
  [API_ERROR_CODES.REFUND_PAID_WITH_STORE_CREDIT]:
    "This credit memo's invoice was paid with credit, so it can't be refunded in money. Nothing was refunded. Apply it to an invoice instead.",
  [API_ERROR_CODES.WALK_IN_STORE_CREDIT_REFUSED]:
    "A walk-in sale's credit can't be refunded in money. Nothing was refunded.",
};

/** Why Refund is off while nothing is picked; the Refund button points at it too (screen readers). */
const PICK_TENDER_COPY = "Choose how you'll pay the customer to continue.";
const RECORDS = "RouteFlow records this refund.";
const TENDER_NOTE: Record<SelectablePaymentMethod, string> = {
  CASH: "Refunded from office cash. This does not change a till drawer.",
  CHECK: `${RECORDS} Write and send the check yourself.`,
  ACH: `${RECORDS} Send the transfer yourself.`,
  ZELLE: `${RECORDS} Send the transfer yourself.`,
  CREDIT_CARD: `${RECORDS} Refund the card on your card terminal.`,
  OTHER: `${RECORDS} Pay the customer yourself.`,
};

const REFERENCE_LABEL: Record<SelectablePaymentMethod, string> = {
  CASH: "Reference",
  OTHER: "Reference",
  CHECK: "Check number",
  CREDIT_CARD: "Card reference",
  ZELLE: "Transfer reference",
  ACH: "Transfer reference",
};

function payoutErrorCopy(err: unknown): string {
  if (outcomeUnknown(err)) return pressAgainCopy("Refund");
  const data = (err as { response?: { data?: { code?: string; savedAmount?: number } } })?.response
    ?.data;
  // Only the key's 409 names an amount: what the first send of this key paid.
  if (data?.savedAmount)
    return `The first refund was saved: ${fmt(data.savedAmount)}. Nothing more was refunded.`;
  return SHEET_CODE_COPY[data?.code ?? ""] ?? genericToastCopy(err);
}

type Source = Omit<PayOutBody, "amount" | "tender" | "reference" | "note"> & {
  available: number;
  customerName: string;
};

/**
 * SA-1552 PR3b: ONE sheet to pay a customer's available advance or credit memo out (owner 12-14 Q1: staff pays at once, no
 * approval step is shown). The source and its amount are fixed when the sheet opens (never when the live balance reloads
 * under it). The Idempotency-Key belongs to the source (usePayOutRefund), so a retry after a lost answer repeats the same
 * payout, also from a sheet opened again.
 */
export function RefundCreditSheet({
  open,
  onClose,
  source,
}: {
  open: boolean;
  onClose: () => void;
  source: Source;
}) {
  const { toast } = useToast();
  const sent = React.useRef(false); // a second click before React re-renders the disabled button
  const [snap, setSnap] = React.useState<Source>(source);
  const [amount, setAmount] = React.useState("");
  // No default: the person picks how the money leaves (persona beta on #5570).
  const [tender, setTender] = React.useState<SelectablePaymentMethod | "">("");
  const [reference, setReference] = React.useState("");
  const [note, setNote] = React.useState("");
  const live = React.useRef(source);
  live.current = source;
  const pay = usePayOutRefund({
    onSuccess: ({ replayed }, { amount: paid }) =>
      toast({
        title: replayed
          ? `${fmt(paid)} was already refunded to ${snap.customerName}.`
          : `Refunded ${fmt(paid)} to ${snap.customerName}.`,
        description: replayed ? "Nothing more was refunded now." : undefined,
        variant: "success",
      }),
    onError: (err) =>
      ownedErrorToast(toast, err, () => ({
        title: "Couldn't refund",
        description: payoutErrorCopy(err),
        variant: "error",
      })),
  });
  React.useEffect(() => {
    if (!open) return;
    sent.current = false;
    setSnap(live.current);
    setAmount(roundMoney(live.current.available).toFixed(2));
    setTender("");
    setReference("");
    setNote("");
  }, [open]);

  const value = Number(amount);
  const validAmount =
    amount !== "" && value > 0 && isWholeCents(value) && value <= roundMoney(snap.available);
  const needsReference = tender !== "" && tender !== "CASH";
  const refLabel = tender ? REFERENCE_LABEL[tender] : "";
  const referenceMissing = needsReference && reference.trim() === "";
  const ready = validAmount && tender !== "" && !referenceMissing;

  const submit = () => {
    if (!ready || sent.current) return;
    sent.current = true;
    const { available: _a, customerName: _n, ...ids } = snap;
    pay.mutate(
      {
        ...ids,
        amount: value,
        tender: tender as SelectablePaymentMethod,
        ...(reference.trim() ? { reference: reference.trim() } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      },
      {
        onSuccess: onClose,
        onError: (err) => {
          sent.current = false;
          // A 409 means the numbers moved: the lists reload (onSettled) and the sheet closes so the next open starts fresh.
          if ((err as { response?: { status?: number } }).response?.status === 409) onClose();
        },
      },
    );
  };

  return (
    <Modal
      open={open}
      onClose={pay.isPending ? () => undefined : onClose}
      title={`Refund to ${snap.customerName}`}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" onClick={onClose} disabled={pay.isPending}>
            Cancel
          </Button>
          <Button
            onClick={submit}
            loading={pay.isPending}
            disabled={!ready}
            aria-describedby={tender === "" ? "refund-tender-note" : undefined}
          >
            {validAmount ? `Refund ${fmt(value)}` : "Refund"}
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        <p className="text-sm text-navy/70">
          {fmt(snap.available)} is available for {snap.customerName}. This is final. To take it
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
            max={snap.available}
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            aria-invalid={amount !== "" && !validAmount}
            aria-describedby={amount !== "" && !validAmount ? "refund-amount-error" : undefined}
            className={FIELD}
          />
          {amount !== "" && !validAmount && (
            <p id="refund-amount-error" className="mt-1 text-xs text-danger">
              Enter an amount up to {fmt(snap.available)}, in dollars and cents.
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
            onChange={(e) => setTender(e.target.value as SelectablePaymentMethod | "")}
            aria-describedby="refund-tender-note"
            className={FIELD}
          >
            <option value="" disabled>
              Choose how to pay
            </option>
            {SELECTABLE_PAYMENT_METHODS.map((m) => (
              <option key={m} value={m}>
                {PAYMENT_METHOD_LABELS[m]}
              </option>
            ))}
          </select>
          <p id="refund-tender-note" className="mt-1 text-xs text-navy/70">
            {tender ? TENDER_NOTE[tender] : PICK_TENDER_COPY}
          </p>
        </div>
        {needsReference && (
          <div>
            <label htmlFor="refund-reference" className={LABEL}>
              {refLabel} (required)
            </label>
            <input
              id="refund-reference"
              type="text"
              maxLength={120}
              value={reference}
              onChange={(e) => setReference(e.target.value)}
              aria-describedby={referenceMissing ? "refund-reference-hint" : undefined}
              className={FIELD}
            />
            {referenceMissing && (
              <p id="refund-reference-hint" className="mt-1 text-xs text-navy/70">
                Enter the {refLabel.toLowerCase()} so this refund can be traced.
              </p>
            )}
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
