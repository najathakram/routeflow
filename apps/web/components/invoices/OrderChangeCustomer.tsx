"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Button } from "@routeflow/ui/web";
import { useInvoice } from "@/lib/api/invoices";
import { useDeniedGroups } from "@/lib/api/my-permissions";
import { ChangeCustomerDialog } from "./ChangeCustomerDialog";

interface OrderForMove {
  status: string;
  counterSale?: boolean | null;
  invoices?: Array<{ id: string; status: string }>;
}

/**
 * W-1854 (amendment 1): the "Change customer" entry on the order screen's Customer card, for a New-sale order whose
 * draft invoice can move with it (delivered, one live invoice, still a draft, not a counter sale). It opens the same
 * dialog and the same `POST /invoices/:id/change-customer` as the invoice screen; the server judges the rest and a
 * refusal shows inside the dialog with its next step. Hidden for every other order, and for staff without FINANCE.
 */
export function movableDraftOf(order: OrderForMove): string | null {
  if (order.status !== "DELIVERED" || order.counterSale) return null;
  const live = (order.invoices ?? []).filter((i) => i.status !== "VOID");
  return live.length === 1 && live[0].status === "DRAFT" ? live[0].id : null;
}

export function OrderChangeCustomer({ order }: { order: OrderForMove }) {
  const router = useRouter();
  const [open, setOpen] = React.useState(false);
  const denied = useDeniedGroups().includes("FINANCE");
  const invoiceId = denied ? null : movableDraftOf(order);
  const { data: invoice } = useInvoice(invoiceId ?? "");
  if (!invoiceId || !invoice) return null;
  return (
    <>
      <Button variant="secondary" size="sm" className="mt-3" onClick={() => setOpen(true)}>
        Change customer
      </Button>
      {open && (
        <ChangeCustomerDialog
          open
          onClose={() => setOpen(false)}
          invoice={invoice}
          from="order"
          onNextStep={() => router.push(`/invoices/${invoiceId}`)}
        />
      )}
    </>
  );
}
