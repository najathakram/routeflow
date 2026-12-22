"use client";

import * as React from "react";
import { Button } from "@routeflow/ui/web";
import { RefundCreditSheet } from "@/components/refunds/RefundCreditSheet";
import { useCustomerAdvancePayments, type AdvancePayment } from "@/lib/api/customers";
import { useMayRefundMoney, useRefundSheetState } from "@/lib/api/refunds";
import { creditBackSources, readCreditBack, type CreditBackMemo } from "@/lib/credit-back";
import { fmt } from "@/lib/formatting";

/** The advances as the server has them now: a cached list from before this screen opened is not enough to tell old from new. */
function useFreshAdvances(customerId: string) {
  const { data, isFetchedAfterMount, refetch } = useCustomerAdvancePayments(customerId);
  React.useEffect(() => void refetch(), [refetch]);
  return isFetchedAfterMount ? data : undefined;
}

/** W-2603: renders nothing; keeps `into` at the customer's advance ids while the edit page is open (null until read). */
export function AdvanceIds({
  customerId,
  into,
}: {
  customerId: string;
  into: React.MutableRefObject<string[] | null>;
}) {
  into.current = useFreshAdvances(customerId)?.map((a) => a.id) ?? null;
  return null;
}

type Invoice = {
  id: string;
  customerId: string;
  customer?: { businessName?: string | null } | null;
  payments?: ReadonlyArray<{ id: string }>;
};

/** W-2603: "Give back $X" for the credit the last save of this invoice made, one payment's credit at a time. */
export function CreditBackButton({ invoice }: { invoice: Invoice }) {
  const may = useMayRefundMoney();
  const memo = may ? readCreditBack(invoice.id) : null;
  if (!memo || memo.customerId !== invoice.customerId) return null;
  return <GiveBack invoice={invoice} memo={memo} />;
}

function GiveBack({ invoice, memo }: { invoice: Invoice; memo: CreditBackMemo }) {
  const advances = useFreshAdvances(memo.customerId);
  // The sheet keeps the row it opened on: a reload under it never swaps or unmounts it.
  const [picked, openSheet, closeSheet] = useRefundSheetState<AdvancePayment>();
  const paymentIds = (invoice.payments ?? []).map((p) => p.id);
  const next = creditBackSources(advances ?? [], paymentIds, memo)[0];
  return (
    <>
      {next && (
        <Button className="mt-2 h-11 w-full sm:w-auto" onClick={() => openSheet(next)}>
          Give back {fmt(Number(next.balance))}
        </Button>
      )}
      {picked && (
        <RefundCreditSheet
          open
          onClose={closeSheet}
          source={{
            sourceKind: "ADVANCE",
            sourceId: picked.id,
            customerId: memo.customerId,
            available: Number(picked.balance),
            customerName: invoice.customer?.businessName ?? "this customer",
          }}
        />
      )}
    </>
  );
}
