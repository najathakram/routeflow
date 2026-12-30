"use client";

import { FileText } from "lucide-react";
import { Button } from "@routeflow/ui/web";
import { isPosOrder } from "@routeflow/types";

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
  order: Parameters<typeof isPosOrder>[0] & { invoices?: { status?: string }[]; status?: string };
  allowed: boolean;
  loading: boolean;
  onGenerate: () => void;
}) {
  // A POS order has its own Create invoice in PosOrderActions.
  // Same gate as the Invoice card: no invoice from a draft or cancelled order.
  if (order.status === "DRAFT" || order.status === "CANCELLED") return null;
  if (!allowed || isPosOrder(order) || order.invoices?.some((i) => i.status !== "VOID"))
    return null;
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
