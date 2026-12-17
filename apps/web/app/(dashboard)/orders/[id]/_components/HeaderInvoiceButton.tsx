"use client";

import { FileText } from "lucide-react";
import { Button } from "@routeflow/ui/web";
import { isPosOrder } from "@routeflow/types";

/**
 * W-2082: "Generate invoice" in the order header, for an order with no invoice yet, so the next step is where the eye
 * lands after creating it. The Invoice card keeps its own button; both call the same handler.
 */
export function HeaderInvoiceButton({
  order,
  allowed,
  loading,
  onGenerate,
}: {
  order: Parameters<typeof isPosOrder>[0] & { invoices?: unknown[] };
  allowed: boolean;
  loading: boolean;
  onGenerate: () => void;
}) {
  // A POS order has its own Create invoice in PosOrderActions.
  if (!allowed || isPosOrder(order) || order.invoices?.length) return null;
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
