"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import type { InvoiceEditPreview } from "@routeflow/types";
import { Button } from "@routeflow/ui/web";
import { INVOICE_EDIT_REFUSAL_COPY } from "@/lib/invoice-edit-refusal-copy";
import {
  CreditMemoForm,
  type MemoInvoice,
} from "../../../../credit-notes/_components/CreditMemoForm";
import { reductionMemoText } from "./credit-memo-text";

/** A fresh Idempotency-Key (the reissue dialog's pattern). */
const newKey = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

/**
 * What must outlive the review step (Back unmounts it): the one key for a difference and the memo made for it. The page holds
 * one object per invoice; both entries are keyed by `excess`, so a different difference starts clean.
 */
export interface MemoHold {
  key?: { excess: number; value: string };
  made?: { excess: number; number?: string };
}

/**
 * W-1722: "Make a credit memo for the difference". Opens the New credit memo form on "Just an amount", pre-filled with the
 * server's `excess` exactly as given (no figure is worked out here, and it is the most the amount may be) and the lines as the
 * reason text. One key stays for this difference however often the form is opened, and once a memo exists the button is
 * replaced by a line, so one review makes one memo. Done returns to the invoice.
 */
export function CreditMemoForDifference({
  excess,
  overTotal,
  reductionLines,
  customer,
  invoice,
  invoiceUpdatedAt,
  hold,
  onExcessRefused,
}: {
  excess: number;
  /** The invoice total the review showed (`totalAfter`): with `excess` it is the one bound, sent to the server as well. */
  overTotal: number;
  reductionLines: InvoiceEditPreview["reductionLines"];
  customer: { id: string; businessName: string };
  invoice: MemoInvoice;
  invoiceUpdatedAt?: string;
  /** The page's holder; without one this component keeps its own (lost when it unmounts). */
  hold?: MemoHold;
  /** W-1884: the server refused the amount as more than the uncredited excess; the review re-runs its preview. */
  onExcessRefused?: () => void;
}) {
  const router = useRouter();
  const forThis = React.useRef(false);
  const [open, setOpen] = React.useState(false);
  const own = React.useRef<MemoHold>({});
  const held = hold ?? own.current;
  const [, redraw] = React.useReducer((n: number) => n + 1, 0);
  if (held.key && held.key.excess !== excess) held.key = undefined;
  // A re-run preview can change `excess` while the form is open: that is a new difference, so a new key, never none.
  if (open) held.key ??= { excess, value: newKey() };
  const memoMade = held.made?.excess === excess ? held.made : null;
  return (
    <>
      {memoMade ? (
        <p role="status" className="text-sm text-navy">
          {memoMade.number ? `Credit memo ${memoMade.number} created` : "Credit memo created"}
        </p>
      ) : (
        <Button
          variant="secondary"
          onClick={() => {
            held.key ??= { excess, value: newKey() };
            setOpen(true);
          }}
        >
          Make a credit memo for the difference
        </Button>
      )}
      <CreditMemoForm
        open={open}
        onClose={() => setOpen(false)}
        onSuccess={() => {
          if (forThis.current) router.push(`/invoices/${invoice.id}`);
        }}
        describeCreated={(cn) =>
          cn.invoiceId === invoice.id ? INVOICE_EDIT_REFUSAL_COPY.CREDIT : undefined
        }
        onMemoCreated={(_id, number, forInvoiceId) => {
          held.made = { excess, number };
          redraw();
          // "For invoice" can be changed in the form, so only a memo the server saved for THIS invoice locks it: land on
          // the invoice (the toast already names the memo and the reason). Any other memo stays on the edit page.
          forThis.current = forInvoiceId === invoice.id;
          if (forThis.current) router.push(`/invoices/${invoice.id}`);
        }}
        customer={customer}
        invoice={invoice}
        initialAmount={excess}
        initialReason={reductionMemoText(invoice.invoiceNumber, reductionLines)}
        idempotencyKey={held.key?.value}
        excessBound={{ max: excess, overTotal }}
        onExcessRefused={onExcessRefused}
        expectedInvoiceUpdatedAt={invoiceUpdatedAt}
      />
    </>
  );
}
