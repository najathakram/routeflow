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
  /** Set when the order sits on a delivery stop (W-1913 PR-B): only an admin moves it. */
  routeRunStopId?: string | null;
  invoices?: Array<{ id: string; status: string }>;
}

/**
 * W-1854 (amendment 1): the "Change customer" entry on the order screen's Customer card, for an order with a draft invoice
 * (not a counter sale; W-3910: its other invoices move too, and it may be part delivered). It opens the same
 * dialog and the same `POST /invoices/:id/change-customer` as the invoice screen; the server judges the rest and a
 * refusal shows inside the dialog with its next step. Hidden for every other order, and for staff without FINANCE.
 */
export function movableDraftOf(order: OrderForMove): string | null {
  if (order.counterSale) return null;
  return order.invoices?.find((i) => i.status === "DRAFT")?.id ?? null;
}

export function OrderChangeCustomer({ order }: { order: OrderForMove }) {
  const router = useRouter();
  /** The invoice the window was opened on: it stays on that one, whatever the order reads meanwhile (W-3910). */
  const [openId, setOpenId] = React.useState<string | null>(null);
  const denied = useDeniedGroups().includes("FINANCE");
  const role = useOptionalAuth()?.user?.role; // fails closed outside an AuthProvider
  const changeOn = useChangeCustomerOn(); // W-1954 A4: off hides the button; support (SUPER_ADMIN) keeps it
  const routed = !!order.routeRunStopId;
  // W-1913 PR-B: moving a route order is for admins only (the server says 403 otherwise).
  const adminOnly = routed && role !== "TENANT_ADMIN" && role !== "SUPER_ADMIN";
  const draftId =
    denied || adminOnly || (!changeOn && role !== "SUPER_ADMIN") ? null : movableDraftOf(order);
  const invoiceId = openId ?? draftId;
  const { data: invoice } = useInvoice(invoiceId ?? "");
  if (!invoiceId || !invoice) return null;
  return (
    <>
      <Button variant="secondary" size="sm" className="mt-3" onClick={() => setOpenId(invoiceId)}>
        Change customer
      </Button>
      {openId && (
        <ChangeCustomerDialog
          open
          onClose={() => setOpenId(null)}
          invoice={invoice}
          from="order"
          canMoveSent={role === "TENANT_ADMIN"}
          onNextStep={() => router.push(`/invoices/${invoiceId}`)}
        />
      )}
    </>
  );
}
