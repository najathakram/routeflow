"use client";

import * as React from "react";
import { useSearchParams } from "next/navigation";
import { Button } from "@routeflow/ui/web";
import { UpdateFromOrderSheet } from "./UpdateFromOrderSheet";

/**
 * B1659 PR-C2 (C2-12): "Update from order" on the invoice page, only where it can work: an order-linked DRAFT that is not a
 * pending mirror. The order badge links here with `?update=from-order`, which opens the sheet on arrival. One mount line in
 * invoices/[id]/page.tsx (ratchet row).
 */
export function UpdateFromOrderAction(props: {
  invoice: { id: string; orderId?: string | null };
  status: string;
  hidden?: boolean;
}) {
  const fromBadge = useSearchParams()?.get("update") === "from-order";
  const usable = props.status === "DRAFT" && !!props.invoice.orderId && !props.hidden;
  const [open, setOpen] = React.useState(usable && fromBadge);
  if (!usable) return null;
  return (
    <>
      <Button variant="secondary" className="h-11" onClick={() => setOpen(true)}>
        Update from order
      </Button>
      <UpdateFromOrderSheet
        invoiceId={props.invoice.id}
        open={open}
        onClose={() => setOpen(false)}
        onUpdated={() => setOpen(false)}
      />
    </>
  );
}
