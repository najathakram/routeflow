"use client";

import * as React from "react";
import { FileText, Pencil, Receipt, Wallet } from "lucide-react";
import { Button } from "@routeflow/ui/web";
import { ReadOnlyHint, WriteButton } from "@/lib/read-only-gate";
import { useDeniedGroups } from "@/lib/api/my-permissions";
import { CreditMemoForm, useCreditMemoModes } from "../../credit-notes/_components/CreditMemoForm";
import { RecordReturnAction } from "../../returns/_components/RecordReturnAction";

/**
 * The customer header's action row: Edit, New Invoice, Record payment (W-1474 R1, hidden when FINANCE is denied)
 * and Record return. Below md the row takes the full width and wraps (at 390 px one line cut Record return in half);
 * at md and up it is one line beside the name.
 */
export function CustomerHeaderActions({
  customerId,
  customerName,
  isRemoved,
  onEdit,
  onRecordPayment,
}: {
  customerId: string;
  customerName: string;
  isRemoved: boolean;
  onEdit: () => void;
  onRecordPayment: () => void;
}) {
  const deniedGroups = useDeniedGroups();
  const modes = useCreditMemoModes();
  const [memoOpen, setMemoOpen] = React.useState(false);
  return (
    <div className="flex w-full flex-wrap items-center gap-2.5 md:w-auto md:shrink-0 md:flex-nowrap">
      {!isRemoved && (
        <Button
          variant="secondary"
          size="sm"
          leftIcon={<Pencil className="h-3.5 w-3.5" />}
          onClick={onEdit}
        >
          Edit
        </Button>
      )}
      <WriteButton
        variant="secondary"
        size="sm"
        leftIcon={<FileText className="h-3.5 w-3.5" />}
        href={`/invoices/new?customerId=${customerId}`}
      >
        New Invoice
      </WriteButton>
      {!deniedGroups.includes("FINANCE") && (
        <WriteButton
          size="sm"
          leftIcon={<Wallet className="h-3.5 w-3.5" />}
          onClick={onRecordPayment}
        >
          Record payment
        </WriteButton>
      )}
      <ReadOnlyHint className="basis-full text-xs text-slate-600" />
      <RecordReturnAction customerId={customerId} customerName={customerName} />
      {(modes.products || modes.amount) && (
        <WriteButton
          variant="secondary"
          size="sm"
          leftIcon={<Receipt className="h-3.5 w-3.5" />}
          onClick={() => setMemoOpen(true)}
        >
          New credit memo
        </WriteButton>
      )}
      <CreditMemoForm
        open={memoOpen}
        onClose={() => setMemoOpen(false)}
        onSuccess={() => setMemoOpen(false)}
        customer={{ id: customerId, businessName: customerName }}
      />
    </div>
  );
}
