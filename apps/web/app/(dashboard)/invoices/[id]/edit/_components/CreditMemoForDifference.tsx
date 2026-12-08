"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import type { InvoiceEditPreview } from "@routeflow/types";
import { Button } from "@routeflow/ui/web";
import {
  CreditMemoForm,
  type MemoInvoice,
} from "../../../../credit-notes/_components/CreditMemoForm";
import { reductionMemoText } from "./credit-memo-text";

/** One key per opening of the prompt (the reissue dialog's pattern): a retry or a second confirm is a replay. */
const newKey = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

/**
 * W-1722: "Make a credit memo for the difference". Opens the New credit memo form on "Just an amount", pre-filled with the
 * server's `excess` exactly as given (no figure is worked out here) and the removed lines as the reason text; a done memo
 * returns to the invoice. Mounted like GiveCreditAction: same form, same invoice binding.
 */
export function CreditMemoForDifference({
  excess,
  reductionLines,
  customer,
  invoice,
}: {
  excess: number;
  reductionLines: InvoiceEditPreview["reductionLines"];
  customer: { id: string; businessName: string };
  invoice: MemoInvoice;
}) {
  const router = useRouter();
  const [open, setOpen] = React.useState(false);
  const key = React.useRef("");
  return (
    <>
      <Button
        variant="secondary"
        onClick={() => {
          key.current = newKey();
          setOpen(true);
        }}
      >
        Make a credit memo for the difference
      </Button>
      <CreditMemoForm
        open={open}
        onClose={() => setOpen(false)}
        onSuccess={() => router.push(`/invoices/${invoice.id}`)}
        customer={customer}
        invoice={invoice}
        initialAmount={excess}
        initialReason={reductionMemoText(invoice.invoiceNumber, reductionLines)}
        idempotencyKey={key.current}
      />
    </>
  );
}
