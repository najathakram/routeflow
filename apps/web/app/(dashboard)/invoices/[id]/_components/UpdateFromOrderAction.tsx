"use client";

import * as React from "react";
import { useSearchParams } from "next/navigation";
import { Button } from "@routeflow/ui/web";
import {
  LANDED_ON_INVOICE_COPY,
  outOfStepOf,
} from "../../../orders/[id]/_components/invoice-out-of-step";
import { UpdateFromOrderSheet } from "./UpdateFromOrderSheet";

/**
 * B1659 PR-C2 (C2-12): "Update from order" on the invoice page, only where it can work: an order-linked DRAFT, a pre-delivery
 * mirror included (the server refuses on payments, batches and groups, never on "not delivered"). The order badge links
 * here with `?update=from-order` and the pickup refusal with `?update=order`; either opens the sheet on arrival. One mount
 * line in invoices/[id]/page.tsx (ratchet row).
 */
export function UpdateFromOrderAction(props: {
  invoice: { id: string; orderId?: string | null; payments?: ReadonlyArray<unknown> | null };
  status: string;
  hidden?: boolean;
}) {
  const update = useSearchParams()?.get("update");
  const fromBadge = update === "from-order" || update === "order";
  const usable = props.status === "DRAFT" && !!props.invoice.orderId && !props.hidden;
  const [open, setOpen] = React.useState(usable && fromBadge);
  // Arriving by the badge's link on an invoice the sheet cannot serve (SENT, paid): a line with the next step. Fixed on
  // arrival, so it stays after the one-shot parameter comes off the address.
  const [landed] = React.useState(() =>
    fromBadge && !usable && props.invoice.orderId
      ? outOfStepOf([
          { id: props.invoice.id, status: props.status, payments: props.invoice.payments ?? [] },
        ])
      : null,
  );
  const trigger = React.useRef<HTMLButtonElement>(null);
  // The link's parameter is one-shot: take it off the address so a reload or a shared link doesn't reopen the sheet.
  React.useEffect(() => {
    if (!fromBadge) return;
    const url = new URL(window.location.href);
    url.searchParams.delete("update");
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  }, [fromBadge]);
  const close = () => {
    setOpen(false);
    // Focus goes back to the control that started it, also when the sheet opened itself on arrival.
    requestAnimationFrame(() => trigger.current?.focus());
  };
  if (!usable) {
    return landed ? (
      <p role="status" className="basis-full text-sm text-navy">
        {LANDED_ON_INVOICE_COPY[landed.kind]}
      </p>
    ) : null;
  }
  return (
    <>
      <Button
        ref={trigger}
        variant="secondary"
        size="sm"
        className="min-h-11"
        onClick={() => setOpen(true)}
      >
        Update from order
      </Button>
      <UpdateFromOrderSheet
        invoiceId={props.invoice.id}
        open={open}
        onClose={close}
        onUpdated={close}
      />
    </>
  );
}
