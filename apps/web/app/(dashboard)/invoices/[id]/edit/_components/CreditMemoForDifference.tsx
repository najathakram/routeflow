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

/** A fresh Idempotency-Key (the reissue dialog's pattern). */
const newKey = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

/**
 * W-1722: "Make a credit memo for the difference". Opens the New credit memo form on "Just an amount", pre-filled with the
 * server's `excess` exactly as given (no figure is worked out here, and it is the most the amount may be) and the lines as the
 * reason text. One key stays for this difference however often the form is opened, and once a memo exists the button is
 * replaced by a line, so one review makes one memo. Done returns to the invoice.
 */
export function CreditMemoForDifference({
  excess,
  reductionLines,
  customer,
  invoice,
  invoiceUpdatedAt,
}: {
  excess: number;
  reductionLines: InvoiceEditPreview["reductionLines"];
  customer: { id: string; businessName: string };
  invoice: MemoInvoice;
  invoiceUpdatedAt?: string;
}) {
  const router = useRouter();
  const [open, setOpen] = React.useState(false);
  const [made, setMade] = React.useState<{ excess: number; number?: string } | null>(null);
  const key = React.useRef<{ excess: number; value: string } | null>(null);
  if (key.current && key.current.excess !== excess) key.current = null;
  const memoMade = made?.excess === excess ? made : null;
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
            key.current ??= { excess, value: newKey() };
            setOpen(true);
          }}
        >
          Make a credit memo for the difference
        </Button>
      )}
      <CreditMemoForm
        open={open}
        onClose={() => setOpen(false)}
        onSuccess={() => router.push(`/invoices/${invoice.id}`)}
        onMemoCreated={(_id, number) => setMade({ excess, number })}
        customer={customer}
        invoice={invoice}
        initialAmount={excess}
        initialReason={reductionMemoText(invoice.invoiceNumber, reductionLines)}
        idempotencyKey={key.current?.value}
        maxAmount={excess}
        expectedInvoiceUpdatedAt={invoiceUpdatedAt}
      />
    </>
  );
}
