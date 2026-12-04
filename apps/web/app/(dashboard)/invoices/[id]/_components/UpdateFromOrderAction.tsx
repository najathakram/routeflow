"use client";

import * as React from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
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
  const search = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const fromBadge = search?.get("update") === "from-order";
  const usable = props.status === "DRAFT" && !!props.invoice.orderId && !props.hidden;
  const [open, setOpen] = React.useState(usable && fromBadge);
  const trigger = React.useRef<HTMLButtonElement>(null);
  // The link's parameter is one-shot: take it off the address so a refresh or a shared link doesn't reopen the sheet.
  React.useEffect(() => {
    if (!fromBadge) return;
    const rest = new URLSearchParams(search?.toString());
    rest.delete("update");
    const query = rest.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per arrival
  }, [fromBadge]);
  const close = () => {
    setOpen(false);
    // Focus goes back to the control that started it, also when the sheet opened itself on arrival.
    requestAnimationFrame(() => trigger.current?.focus());
  };
  if (!usable) return null;
  return (
    <>
      <Button ref={trigger} variant="secondary" size="sm" onClick={() => setOpen(true)}>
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
