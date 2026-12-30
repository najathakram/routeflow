"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Button } from "@routeflow/ui/web";
import { useInvoice } from "@/lib/api/invoices";
import { useOptionalAuth } from "@/lib/auth-context";
import { useDeniedGroups } from "@/lib/api/my-permissions";
import { useChangeCustomerOn } from "@/lib/client-switches";
import { ChangeCustomerDialog } from "./ChangeCustomerDialog";

interface OrderForMove {
  status: string;
  counterSale?: boolean | null;
  routeRunId?: string | null;
  /** Set when the order sits on a delivery stop (W-1913 PR-B): only an admin moves it. */
  routeRunStopId?: string | null;
  invoices?: Array<{ id: string; status: string }>;
}

/**
 * W-1854 (amendment 1): the "Change customer" entry on the order screen's Customer card, for an order whose draft invoice
 * can move with it (one live invoice, still a draft, not a counter sale; W-3620: delivered, or on no run and not part-delivered). It opens the same
 * dialog and the same `POST /invoices/:id/change-customer` as the invoice screen; the server judges the rest and a
 * refusal shows inside the dialog with its next step. Hidden for every other order, and for staff without FINANCE.
 */
export function movableDraftOf(order: OrderForMove): string | null {
  const onRun = !!order.routeRunId || !!order.routeRunStopId;
  if (order.status !== "DELIVERED" && (onRun || order.status === "PARTIALLY_DELIVERED"))
    return null;
  if (order.counterSale) return null;
  const live = (order.invoices ?? []).filter((i) => i.status !== "VOID");
  return live.length === 1 && live[0].status === "DRAFT" ? live[0].id : null;
}

export function OrderChangeCustomer({ order }: { order: OrderForMove }) {
  const router = useRouter();
  const [open, setOpen] = React.useState(false);
  const denied = useDeniedGroups().includes("FINANCE");
  const role = useOptionalAuth()?.user?.role; // fails closed outside an AuthProvider
  const changeOn = useChangeCustomerOn(); // W-1954 A4: off hides the button; support (SUPER_ADMIN) keeps it
  const routed = !!order.routeRunStopId;
  // W-1913 PR-B: moving a delivered route order is for admins only (the server says 403 otherwise).
  const adminOnly = routed && role !== "TENANT_ADMIN" && role !== "SUPER_ADMIN";
  const invoiceId =
    denied || adminOnly || (!changeOn && role !== "SUPER_ADMIN") ? null : movableDraftOf(order);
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
          routed={routed}
          onNextStep={() => router.push(`/invoices/${invoiceId}`)}
        />
      )}
    </>
  );
}
