"use client";

// W-3147: "Mark delivered" (pickup: "Picked up") on the note of any undelivered sale, through the order page's own doors.
// W-2860's door (IssueDraftSale) finishes a saved sale; the page mounts this only where that button isn't offered.
import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button, Modal, useToast } from "@routeflow/ui/web";
import { routeHeldNotice, savedWithoutInvoice, type BlockedLine } from "@routeflow/types";
import { BlockedLinesDialog } from "@/components/BlockedLinesDialog";
import type { useCreditLimitGuard } from "@/components/CreditLimitGuardDialog";
import { invalidateInvoiceMoney, type Invoice } from "@/lib/api/invoices";
import { useDeniedGroups } from "@/lib/api/my-permissions";
import { useOrder, useUpdateOrderStatus, type Order } from "@/lib/api/orders";
import { parseSellingRestricted } from "@/lib/api/selling-restricted";
import { useAuth } from "@/lib/auth-context";
import { seesStaffControls } from "@/lib/default-unit-line";
import { orderErrorText } from "@/lib/order-error-text";
import { useReadOnlyGate } from "@/lib/read-only-gate";
import { readOnlyToastShown } from "@/lib/read-only-refusal";
import type { useRestrictionWarningRetry } from "@/lib/use-restriction-warning-retry";
import {
  PickupHandOverButton,
  PickupHandOverDialog,
} from "../../../orders/[id]/_components/PickupHandOver";
import { useInvoiceMissing } from "../../../orders/[id]/_components/useInvoiceMissing";
import { useInvoiceLicenseGuard } from "../../new/_components/InvoiceLicenseGuard";
import { PendingMirrorNote } from "./PendingMirrorNote";

type Props = {
  invoice: Invoice;
  /** The note is due: a pending mirror that W-2860's button doesn't cover. */
  show: boolean;
  orderStoreOnly: boolean | null;
  rw: ReturnType<typeof useRestrictionWarningRetry>;
  credit: ReturnType<typeof useCreditLimitGuard>;
};

/** Latched: the dialogs (a hand-over's change due, a payment retry) outlive the note that opened them. */
export function MirrorDelivery(props: Props) {
  const [due, setDue] = React.useState(props.show);
  if (props.show && !due) setDue(true);
  return due ? <Door {...props} /> : null;
}

function Door({ invoice, show, orderStoreOnly, rw, credit }: Props) {
  // staff with orders access, as the order page's own action bar
  const role = useAuth().user?.role;
  const denied = useDeniedGroups();
  const mayDeliver = seesStaffControls(role) && !denied.includes("ORDERS");
  const { readOnly } = useReadOnlyGate();
  const status = invoice.order?.status ?? "";
  const path = invoice.order?.fulfillPath;
  const pickup = path === "PICKUP";
  // A carrier sale ships through its own steps; a pickup is handed over where the order page offers it.
  const offered =
    mayDeliver &&
    !readOnly &&
    path !== "SHIP" &&
    ["CONFIRMED", "OUT_FOR_DELIVERY", ...(pickup ? [] : ["PENDING"])].includes(status);
  const query = useOrder(offered ? (invoice.orderId as string) : "");
  const update = useUpdateOrderStatus({ localErrorToast: true });
  const license = useInvoiceLicenseGuard(invoice.customer);
  const invoiceMissing = useInvoiceMissing();
  const { toast } = useToast();
  const qc = useQueryClient();
  const [confirm, setConfirm] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const [restricted, setRestricted] = React.useState<BlockedLine[] | null>(null);
  const [handOver, setHandOver] = React.useState<Order | null>(null);
  const sending = React.useRef(false); // a second click before the first settles is dropped

  const refresh = () => invalidateInvoiceMoney(qc, invoice.id);

  /** The order as it is NOW: someone else may have moved it since the invoice was read. */
  const readOrder = async (): Promise<Order | null> => {
    const answer = await query.refetch();
    if (answer.isError || !answer.data) {
      setError(orderErrorText(answer.error));
      return null;
    }
    return answer.data;
  };

  const done = (title: string) => {
    setConfirm(false);
    refresh();
    toast({ title, variant: "success" });
  };

  const deliver = async () => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError("");
    let confirmed = false;
    try {
      const order = await readOrder();
      if (!order) return;
      if (order.status === "DELIVERED") return done("Already marked delivered");
      if (order.status === "PENDING") {
        await update.mutateAsync(rw.attach({ id: order.id, status: "CONFIRMED" }));
        confirmed = true;
      } else if (order.status !== "CONFIRMED" && order.status !== "OUT_FOR_DELIVERY") {
        setError("This sale can't be marked delivered now. Check the order.");
        refresh();
        return;
      }
      const saved = await update.mutateAsync(rw.attach({ id: order.id, status: "DELIVERED" }));
      routeHeldNotice(saved, order.lineItems, toast);
      done("Marked delivered");
    } catch (err) {
      if (confirmed) refresh(); // the first step saved
      if (readOnlyToastShown(err)) return setConfirm(false);
      if (savedWithoutInvoice(err)) {
        invoiceMissing(err, () => {});
        setConfirm(false);
        return refresh();
      }
      const blocked = parseSellingRestricted(err);
      const own =
        rw.handle(err, deliver) ||
        license.handle(err, deliver, invoice.orderId as string) ||
        credit.caught(err);
      if (blocked) setRestricted(blocked);
      if (own || blocked) return setConfirm(false); // that dialog owns the screen
      setConfirm(true);
      setError(
        `${confirmed ? "The order is confirmed, but not delivered yet. " : ""}${orderErrorText(err)}`,
      );
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  const openHandOver = async () => {
    setError("");
    const order = await readOrder();
    if (!order) return;
    if (order.status !== "CONFIRMED" && order.status !== "OUT_FOR_DELIVERY") return refresh();
    setHandOver(order);
  };

  const action = !offered ? null : pickup ? (
    <PickupHandOverButton onOpen={() => void openHandOver()} />
  ) : (
    <Button
      size="sm"
      className="min-h-11"
      onClick={() => {
        setError("");
        setConfirm(true);
      }}
    >
      Mark delivered
    </Button>
  );
  const errorLine = error ? (
    <p role="alert" className="text-sm text-red-700">
      {error}
    </p>
  ) : null;

  return (
    <>
      {show && (
        <PendingMirrorNote
          invoice={invoice}
          orderStoreOnly={orderStoreOnly}
          action={
            action && (
              <div className="mt-2 space-y-1">
                {action}
                {!confirm && errorLine}
              </div>
            )
          }
        />
      )}
      {confirm && (
        <Modal
          open
          onClose={() => !busy && setConfirm(false)}
          title="Mark as delivered?"
          className="max-w-md"
          footer={
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                variant="secondary"
                className="min-h-11"
                disabled={busy}
                onClick={() => setConfirm(false)}
              >
                Not yet
              </Button>
              <Button
                className="min-h-11"
                loading={busy}
                disabled={busy}
                onClick={() => void deliver()}
              >
                Mark delivered
              </Button>
            </div>
          }
        >
          <div className="space-y-2 text-sm">
            <p>The goods are with the customer. You can send the invoice next.</p>
            {errorLine}
          </div>
        </Modal>
      )}
      {handOver && (
        <PickupHandOverDialog
          order={handOver}
          open
          onClose={() => {
            setHandOver(null);
            refresh();
          }}
        />
      )}
      {license.dialog}
      <BlockedLinesDialog lines={restricted} onClose={() => setRestricted(null)} />
    </>
  );
}
