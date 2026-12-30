"use client";

import { STAFF_ACCESS_COPY, useStaffAccess } from "@/lib/staff-access";
import { useState } from "react";
import Link from "next/link";
import { Button } from "@routeflow/ui/web";
import { formatMoney } from "@/lib/format";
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
 * "Back to editing". Once the server counts an earlier memo, the way back is the main button and another memo the second.
 */
export function RefusalNotice({
  refusal,
  invoiceId,
  memo,
  testId,
  earlier = 0,
  onMemoClosed,
  checking = false,
}: {
  refusal: ReviewRefusal;
  invoiceId: string;
  memo?: { customer: { id: string; businessName: string }; invoice: MemoInvoice };
  testId?: string;
  /** The server's `creditedBefore`. */
  earlier?: number;
  /** Asks the server again: a memo may have been made. */
  onMemoClosed?: () => void;
  /** The server hasn't answered since the memo form closed. */
  checking?: boolean;
}) {
  const modes = useCreditMemoModes();
  const { limited } = useStaffAccess();
  const [open, setOpen] = useState(false);
  const memoOffered =
    refusal.door === "memo" &&
    !!memo &&
    (!memo.invoice.status || invoiceTakesCredit(memo.invoice.status)) &&
    (modes.products || modes.amount);
  const toCustomer = refusal.door === "customer" && !!memo;
  const again = refusal.door === "memo" && earlier > 0;
  const backFirst = again || (refusal.door === "memo" && checking);
  const close = () => {
    setOpen(false);
    onMemoClosed?.();
  };
  return (
    <div role="alert" className="flex flex-col items-start gap-1" data-testid={testId}>
      {again && !refusal.named && (
        <p className="text-sm text-danger">
          Earlier credit memos from this invoice: {formatMoney(earlier)}. If that was for this
          change, you&apos;re done.
        </p>
      )}
      <p className="text-sm text-danger">{refusal.sentence}</p>
      {limited && refusal.door !== "back" && (
        <p className="text-sm text-danger">
          {refusal.door === "memo" ? STAFF_ACCESS_COPY.memoByAdmin : STAFF_ACCESS_COPY.helpByAdmin}
        </p>
      )}
      {backFirst && (
        <Button className="min-h-[44px]" href={`/invoices/${invoiceId}`}>
          Back to the invoice
        </Button>
      )}
      {memoOffered && !checking && (
        <WriteButton variant="secondary" className="min-h-[44px]" onClick={() => setOpen(true)}>
          {again ? "Give another credit memo" : "Give credit memo"}
        </WriteButton>
      )}
      {toCustomer && (
        <Link className={DOOR_LINK} href={`/customers/${memo.customer.id}?tab=billing`}>
          Open the customer
        </Link>
      )}
      {refusal.door !== "back" && !memoOffered && !toCustomer && !backFirst && (
        <Link className={DOOR_LINK} href={`/invoices/${invoiceId}`}>
          Open the invoice
        </Link>
      )}
      {memoOffered && (
        <CreditMemoForm
          open={open}
          onClose={close}
          onSuccess={close}
          customer={memo.customer}
          invoice={memo.invoice}
        />
      )}
    </div>
  );
}
