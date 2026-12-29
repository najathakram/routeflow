"use client";

// W-3147: "Mark delivered" (pickup: "Picked up") on the note of any undelivered sale, through the order page's own doors.
// W-2860's door (IssueDraftSale) finishes a saved sale; the page mounts this only where that button isn't offered.
import * as React from "react";
import Link from "next/link";
import { useQueryClient } from "@tanstack/react-query";
import { Button, Modal, useToast } from "@routeflow/ui/web";
import {
  API_ERROR_CODES,
  ORDER_DELIVERED_ON_ROUTE_STOP_COPY,
  routeHeldNotice,
} from "@routeflow/types";
import type { useCreditLimitGuard } from "@/components/CreditLimitGuardDialog";
import type { useRestrictionWarningRetry } from "@/lib/use-restriction-warning-retry";
import { invalidateInvoiceMoney, type Invoice } from "@/lib/api/invoices";
import { useDeniedGroups } from "@/lib/api/my-permissions";
import type { RouteRun } from "@/lib/api/routes";
import { apiClient } from "@/lib/api-client";
import { useOrder, useUpdateOrderStatus, type Order } from "@/lib/api/orders";
import { useAuth } from "@/lib/auth-context";
import { seesStaffControls } from "@/lib/default-unit-line";
import { useFocusReturn } from "@/lib/hooks/useFocusReturn";
import { orderErrorText } from "@/lib/order-error-text";
import { useReadOnlyGate } from "@/lib/read-only-gate";
import { readOnlyToastShown } from "@/lib/read-only-refusal";
import {
  PickupHandOverButton,
  PickupHandOverDialog,
} from "../../../orders/[id]/_components/PickupHandOver";
import { PendingMirrorNote } from "./PendingMirrorNote";

const OPEN = ["PENDING", "CONFIRMED", "OUT_FOR_DELIVERY"];
type ErrorBody = { code?: string; message?: string };
const STALE = "This sale can't be marked delivered now. Check the order.";
const LOST = "We couldn't confirm this went through. Press Mark delivered again to check.";
const link = "font-semibold text-brand-700 underline";
/** Answered AFTER the status was stored: the invoice is what's wrong, and the server says how. */
const AFTER_WRITE: string[] = [
  API_ERROR_CODES.ORDER_INVOICE_SETTLE_FAILED,
  API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW,
];

/** Where focus goes once the note's button is gone: the page's Issue invoice. */
const issueButton = () =>
  Array.from(document.querySelectorAll("button")).find(
    (b) => !b.disabled && b.textContent?.trim() === "Issue invoice",
  ) ?? null;

/** The server lets the office deliver a stop's order only once that stop is completed. Unknown = not completed. */
async function stopCompleted({ routeRunId, routeRunStopId }: Order): Promise<boolean> {
  try {
    const { data } = await apiClient.get<RouteRun>(`/route-runs/${routeRunId}`);
    return !!data.stops?.some((s) => s.id === routeRunStopId && s.status === "COMPLETED");
  } catch {
    return false;
  }
}

type Props = {
  invoice: Invoice;
  /** The note is due: a pending mirror that W-2860's button doesn't cover. */
  show: boolean;
  orderStoreOnly: boolean | null;
  rw: ReturnType<typeof useRestrictionWarningRetry>; // its dialog is the page's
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
  // A carrier sale ships through its own steps. A pickup's hand-over takes a Pending order in one step.
  const offered = mayDeliver && !readOnly && path !== "SHIP" && OPEN.includes(status);
  // Never "": the button can outlive `offered` (the dialog after a lost answer), and "" reads the order LIST.
  const query = useOrder(mayDeliver ? (invoice.orderId as string) : "");
  const update = useUpdateOrderStatus({ localErrorToast: true });
  const { toast } = useToast();
  const qc = useQueryClient();
  const [confirm, setConfirm] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const [runId, setRunId] = React.useState(""); // the run an error sends the reader to
  const [problem, setProblem] = React.useState<"" | "review" | "settle">(""); // delivered, invoice trouble
  const [handOver, setHandOver] = React.useState<Order | null>(null);
  const sending = React.useRef(false); // a second click before the first settles is dropped
  const trouble = React.useRef<HTMLParagraphElement>(null);
  const focus = useFocusReturn(() => trouble.current ?? issueButton());
  const opener = React.useRef<HTMLElement | null>(null); // of the hand-over dialog

  const clearError = () => {
    setError("");
    setRunId("");
  };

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

  /** Re-read first, so the dialog closes onto a page whose Send is already open. */
  const close = async () => {
    refresh();
    await qc.invalidateQueries({ queryKey: ["invoices", invoice.id] }, { cancelRefetch: false });
    setConfirm(false);
  };
  const done = async (title: string) => {
    await close();
    toast({ title, variant: "success" });
  };

  const deliver = async () => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    clearError();
    let confirmed = false;
    try {
      const order = await readOrder();
      if (!order) return;
      if (order.status === "DELIVERED") {
        const review = order.invoicesNeedReview;
        if (!review?.flagged) return await done("Already marked delivered");
        setProblem("review");
        return await close();
      }
      if (order.status === "PENDING") {
        // Before the first call: confirming would tell the customer about a delivery the server will refuse.
        if (order.routeRunStopId && !(await stopCompleted(order))) {
          setRunId(order.routeRunId ?? "");
          setError(ORDER_DELIVERED_ON_ROUTE_STOP_COPY);
          return;
        }
        await update.mutateAsync(rw.attach({ id: order.id, status: "CONFIRMED" }));
        confirmed = true;
      } else if (order.status !== "CONFIRMED" && order.status !== "OUT_FOR_DELIVERY") {
        setError(STALE);
        refresh();
        return;
      }
      const saved = await update.mutateAsync(rw.attach({ id: order.id, status: "DELIVERED" }));
      routeHeldNotice(saved, order.lineItems, toast);
      await done("Marked delivered");
    } catch (err) {
      if (confirmed) refresh(); // the first step saved
      if (readOnlyToastShown(err)) return setConfirm(false);
      const answer = (err as { response?: { status: number; data?: ErrorBody } }).response;
      const code = answer?.data?.code;
      if (code && AFTER_WRITE.includes(code)) {
        setProblem(code === API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW ? "review" : "settle");
        return await close();
      }
      // those dialogs own the screen
      if (rw.handle(err, deliver) || credit.caught(err)) return setConfirm(false);
      setConfirm(true);
      if (!answer || answer.status >= 500) {
        refresh();
        return setError(LOST);
      }
      // An uncoded 400 can be the server's "Cannot transition": someone moved the order under us.
      if (answer.status === 400 && !code) {
        const now = (await query.refetch()).data;
        if (now && !OPEN.includes(now.status)) {
          refresh();
          return setError(STALE);
        }
      }
      setError(
        `${confirmed ? "The order is confirmed, but not delivered yet. " : ""}${orderErrorText(err)}`,
      );
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  const openHandOver = async () => {
    opener.current = document.activeElement as HTMLElement | null;
    clearError();
    const order = await readOrder();
    if (!order) return;
    if (!OPEN.includes(order.status)) return refresh();
    setHandOver(order);
  };

  const closeHandOver = async () => {
    setHandOver(null);
    refresh();
    await qc.invalidateQueries({ queryKey: ["invoices", invoice.id] }, { cancelRefetch: false });
    // after the dialog's own restore, which has no trigger to go back to
    setTimeout(() => (opener.current?.isConnected ? opener.current : issueButton())?.focus());
  };

  const action = !offered ? null : pickup ? (
    <PickupHandOverButton onOpen={() => void openHandOver()} />
  ) : (
    <Button
      size="sm"
      className="min-h-11"
      onClick={() => {
        clearError();
        setConfirm(true);
      }}
    >
      Mark delivered
    </Button>
  );
  const errorLine = error ? (
    <p role="alert" className="text-sm text-red-700">
      {error}
      {runId && (
        <>
          {" "}
          <Link href={`/routes/${runId}`} className={link}>
            Open the run
          </Link>
        </>
      )}
    </p>
  ) : null;

  return (
    <>
      {problem && (
        <p
          ref={trouble}
          tabIndex={-1}
          role="alert"
          className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm"
        >
          This sale is marked delivered.{" "}
          {problem === "settle"
            ? "Its invoice isn't finished: check it before you send it."
            : invoice.status === "DRAFT"
              ? "Its invoice doesn't match the order: choose Update from order before you send it."
              : "Its invoice doesn't match the order: open the order to review it."}{" "}
          <Link href={`/orders/${invoice.orderId}`} className={link}>
            Open the order
          </Link>
        </p>
      )}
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
          {...focus}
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
            <p>
              The goods are with the customer.{" "}
              {status === "PENDING"
                ? "They get your usual messages for both steps: order confirmed, then delivered."
                : "They get your usual delivered message."}{" "}
              You can issue the invoice next.
            </p>
            <p>
              Pressed by mistake?{" "}
              <Link href={`/orders/${invoice.orderId}`} className={link}>
                Open the order
              </Link>{" "}
              and choose Reopen order.
            </p>
            {errorLine}
          </div>
        </Modal>
      )}
      {handOver && (
        <PickupHandOverDialog order={handOver} open onClose={() => void closeHandOver()} />
      )}
    </>
  );
}
