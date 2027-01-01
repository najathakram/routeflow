"use client";

import { FileText } from "lucide-react";
import { Button } from "@routeflow/ui/web";
import { isPosOrder } from "@routeflow/types";
import { liveInvoices } from "./InvoicedEditNotice";

/** W-3788: one rule for both Generate buttons: no live invoice, and (beside a void one) something left to bill. */
export function canGenerateInvoice(order: { invoices?: { status?: string }[]; lineItems?: any[] }) {
  const left = (li: any) => (li.toBill ?? Number(li.qty) - Number(li.invoicedQty ?? 0)) > 0.001;
  return (
    !liveInvoices(order.invoices).length &&
    (!order.invoices?.length || !!order.lineItems?.some(left))
  );
}

/**
 * W-2082: "Generate invoice" in the order header, for an order with no live invoice (none, or only
 * void ones), so the next step is where the eye lands. The Invoice card keeps its own button; both
 * call the same handler.
 */
export function HeaderInvoiceButton({
  order,
  allowed,
  loading,
  onGenerate,
}: {
  order: Parameters<typeof isPosOrder>[0] &
    Parameters<typeof canGenerateInvoice>[0] & { status?: string };
  allowed: boolean;
  loading: boolean;
  onGenerate: () => void;
}) {
  // A POS order has its own Create invoice in PosOrderActions.
  // Same gate as the Invoice card: no invoice from a draft or cancelled order.
  if (order.status === "DRAFT" || order.status === "CANCELLED") return null;
  if (!allowed || isPosOrder(order) || !canGenerateInvoice(order)) return null;
  return (
    <Button
      size="sm"
      variant="secondary"
      leftIcon={<FileText className="h-4 w-4" />}
      loading={loading}
      onClick={onGenerate}
    >
      Generate invoice
    </Button>
  );
}
