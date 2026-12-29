"use client";

import * as React from "react";
import { Button } from "@routeflow/ui/web";
import { CheckCircle2 } from "lucide-react";
import type { Order } from "@/lib/api/orders";
import { useOptionalAuth } from "@/lib/auth-context";
import { useCounterSaleGate } from "@/lib/api/counter-sale";
import { isPosOrder } from "@routeflow/types";
import { heldPickupStoreKey } from "@/lib/counter-sale";
import { PickupCompleteDialog, type HeldPickupKey } from "./PickupCompleteDialog";

/**
 * The "Picked up" action of a PICKUP order (CONFIRMED or Ready for pickup). The button lives in the status-gated
 * action rows, but the DIALOG (`PickupHandOverDialog`) is mounted by the page OUTSIDE them: completing the pickup
 * refetches the order as DELIVERED, which unmounts those rows, and the dialog's result (cash change, "Payment not
 * recorded" + Retry) must outlive that.
 */
export function PickupHandOverButton({
  onOpen,
  label = "Picked up",
}: {
  onOpen: () => void;
  label?: string;
}) {
  // BO-07: completing a pickup is a till action, so an operator whose admin switched ORDERS off is not offered it
  // (the server refuses it too).
  const { mayUseTill, loading } = useCounterSaleGate();
  if (!mayUseTill || loading) return null;
  return (
    <Button
      size="sm"
      className="h-11"
      leftIcon={<CheckCircle2 className="h-4 w-4" />}
      onClick={onOpen}
    >
      {label}
    </Button>
  );
}

export function PickupHandOverDialog({
  order,
  open,
  onClose,
  complete = false,
}: {
  order: Order;
  open: boolean;
  onClose: () => void;
  /** I-120: opened from "Complete at counter" */
  complete?: boolean;
}) {
  // An UNKNOWN outcome's key outlives the dialog's close/reopen (cleared only on a known outcome).
  const heldKey = React.useRef<HeldPickupKey>(null);
  const authUser = useOptionalAuth()?.user;
  const storeKey = heldPickupStoreKey(authUser?.tenantSlug, authUser?.id, order.id);
  return (
    <PickupCompleteDialog
      heldKey={heldKey}
      storeKey={storeKey}
      open={open}
      onClose={onClose}
      orderId={order.id}
      orderNumber={order.orderNumber}
      total={Number(order.total)}
      invoices={order.invoices ?? []}
      pickupDue={order.pickupDue}
      isWalkIn={order.customer?.isWalkIn === true}
      customerId={order.customerId ?? null}
      customerEmail={order.customer?.email}
      customerName={order.customer?.businessName ?? null}
      handOver={isPosOrder(order)}
      completeMode={complete}
    />
  );
}
