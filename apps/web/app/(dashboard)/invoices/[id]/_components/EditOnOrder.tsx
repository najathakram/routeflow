"use client";

import Link from "next/link";
import type { Invoice } from "@/lib/api/invoices";
import { useDeniedGroups } from "@/lib/api/my-permissions";
import { useInvoiceLedSwitch } from "@/lib/invoice-first-business";
import { useStaffAccess } from "@/lib/staff-access";
import { DOOR_LINK } from "../edit/_components/RefusalNotice";

/** The bar's and the menu's "Edit on order": the order, open for this invoice's lines. */
export const editOnOrder = (
  invoice: Pick<Invoice, "orderId" | "invoiceNumber" | "editBlocked">,
) => ({
  label: "Edit on order",
  href: `/orders/${invoice.editBlocked?.orderId ?? invoice.orderId}?edit=invoice&invoice=${encodeURIComponent(invoice.invoiceNumber)}`,
});

/**
 * W-3773: the second way beside Edit, for an invoice with an order. Null where the order isn't the person's to open, or
 * the business sells by invoice.
 */
export function useEditOnOrder(invoice: Invoice | undefined, enabled = true) {
  const { limited } = useStaffAccess();
  const ordersDenied = useDeniedGroups().includes("ORDERS");
  const invoiceLed = useInvoiceLedSwitch({ enabled });
  return enabled && invoice?.orderId && !limited && !ordersDenied && !invoiceLed
    ? editOnOrder(invoice)
    : null;
}

/**
 * The same way on, for a last line off or a total of zero, which the invoice refuses. The order refuses it too while a
 * payment is on the invoice (ORDER_EDIT_INVOICE_HAS_PAYMENTS) or it is one of a split (ORDER_EDIT_EMPTIES_ONE_INVOICE).
 */
export function useTakenOnOrder(invoice: Invoice) {
  const way = useEditOnOrder(invoice);
  const paid = invoice.payments?.some((p) => p.status !== "VOID");
  return invoice.invoiceGroupId || paid ? null : way;
}

export function EditOnOrderLink({ invoice }: { invoice: Invoice }) {
  const way = useTakenOnOrder(invoice);
  return (
    way && (
      <Link className={DOOR_LINK} href={way.href}>
        {way.label}
      </Link>
    )
  );
}
