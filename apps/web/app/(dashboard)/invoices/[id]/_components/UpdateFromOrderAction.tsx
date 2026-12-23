"use client";

import * as React from "react";
import { useSearchParams } from "next/navigation";
import { Button } from "@routeflow/ui/web";
import {
  LANDED_ON_INVOICE_COPY,
  outOfStepOf,
} from "../../../orders/[id]/_components/invoice-out-of-step";
import { OPEN_UPDATE_FROM_ORDER_EVENT } from "@/lib/invoice-send-refusal";
import { UPDATE_FROM_ORDER_PARAM } from "@/lib/invoice-update-link";
import { UpdateFromOrderSheet } from "./UpdateFromOrderSheet";

// The one constant every writer builds its link from (lib/invoice-update-link.ts), split once into the name and value read here.
const [PARAM, PARAM_VALUE] = UPDATE_FROM_ORDER_PARAM.split("=");

/**
 * B1659 PR-C2 (C2-12): "Update from order" on the invoice page, only where it can work: an order-linked DRAFT, a pre-delivery
 * mirror included (the server refuses on payments, batches and groups, never on "not delivered"). The order badge links
 * here, and so does every refusal that names it, all through `invoiceUpdateFromOrderHref`; the parameter opens the sheet on
 * arrival. One mount line in invoices/[id]/page.tsx (ratchet row).
 */
export function UpdateFromOrderAction(props: {
  invoice: { id: string; orderId?: string | null; payments?: ReadonlyArray<unknown> | null };
  status: string;
  hidden?: boolean;
  /** W-2616: an invoice-led sale, edited as it stands. */
  sale?: boolean;
}) {
  const fromBadge = useSearchParams()?.get(PARAM) === PARAM_VALUE;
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
  // The refused Send's toast asks for the sheet (lens-0845 (a)); only where the button itself would show.
  React.useEffect(() => {
    if (!usable) return;
    const openSheet = () => setOpen(true);
    window.addEventListener(OPEN_UPDATE_FROM_ORDER_EVENT, openSheet);
    return () => window.removeEventListener(OPEN_UPDATE_FROM_ORDER_EVENT, openSheet);
  }, [usable]);
  // The link's parameter is one-shot: take it off the address so a reload or a shared link doesn't reopen the sheet.
  React.useEffect(() => {
    if (!fromBadge) return;
    const url = new URL(window.location.href);
    url.searchParams.delete(PARAM);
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
        {LANDED_ON_INVOICE_COPY[props.sale && landed.kind === "SENT" ? "SENT_SALE" : landed.kind]}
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
