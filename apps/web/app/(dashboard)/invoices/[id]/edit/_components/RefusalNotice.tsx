"use client";

import { useState } from "react";
import Link from "next/link";
import { WriteButton } from "@/lib/read-only-gate";
import type { ReviewRefusal } from "@/lib/invoice-edit-refusal-copy";
import {
  CreditMemoForm,
  useCreditMemoModes,
  type MemoInvoice,
} from "../../../../credit-notes/_components/CreditMemoForm";
import { invoiceTakesCredit } from "../../../../credit-notes/_components/memo-invoice-status";

export const DOOR_LINK =
  "inline-flex min-h-[44px] items-center text-sm font-medium text-navy underline underline-offset-2";

/**
 * W-2582: one sentence and one working way on for a hold or a refusal. The memo door is `GiveCreditAction`'s form; with no
 * named customer, or no right to give credit, the way on is the invoice itself. A "back" refusal uses the review's own
 * "Back to editing".
 */
export function RefusalNotice({
  refusal,
  invoiceId,
  memo,
  testId,
}: {
  refusal: ReviewRefusal;
  invoiceId: string;
  memo?: { customer: { id: string; businessName: string }; invoice: MemoInvoice };
  testId?: string;
}) {
  const modes = useCreditMemoModes();
  const [open, setOpen] = useState(false);
  const [made, setMade] = useState(false);
  const memoOffered =
    refusal.door === "memo" &&
    !!memo &&
    (!memo.invoice.status || invoiceTakesCredit(memo.invoice.status)) &&
    (modes.products || modes.amount);
  const toCustomer = refusal.door === "customer" && !!memo;
  return (
    <div role="alert" className="flex flex-col items-start gap-1" data-testid={testId}>
      <p className="text-sm text-danger">{refusal.sentence}</p>
      {memoOffered &&
        (made ? (
          <p role="status" className="text-sm text-navy">
            Credit memo created
          </p>
        ) : (
          <WriteButton variant="secondary" className="min-h-[44px]" onClick={() => setOpen(true)}>
            Give credit memo
          </WriteButton>
        ))}
      {toCustomer && (
        <Link className={DOOR_LINK} href={`/customers/${memo.customer.id}?tab=billing`}>
          Open the customer
        </Link>
      )}
      {refusal.door !== "back" && !memoOffered && !toCustomer && (
        <Link className={DOOR_LINK} href={`/invoices/${invoiceId}`}>
          Open the invoice
        </Link>
      )}
      {memoOffered && (
        <CreditMemoForm
          open={open}
          onClose={() => setOpen(false)}
          onSuccess={() => setOpen(false)}
          onMemoCreated={() => setMade(true)}
          customer={memo.customer}
          invoice={memo.invoice}
        />
      )}
    </div>
  );
}
