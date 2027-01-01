"use client";

// W-3627: the order day and the delivery day of a saved order, in one dialog. The server moves the invoices and judges
// every day; the dialog says beforehand what will move, and puts a refusal beside the day it is about.
import * as React from "react";
import { Button, Input, Modal, useToast } from "@routeflow/ui/web";
import { orderDateRange } from "@routeflow/pricing";
import { API_ERROR_CODES } from "@routeflow/types";
import { usePatchOrderDates, type Order } from "@/lib/api/orders";
import { calendarDateFromIso } from "@/lib/calendar-date";
import { orderDateRefusalCopy } from "@/lib/counter-order-date";
import { longDay } from "@/lib/natural-date";
import { ownedErrorLine } from "@/lib/read-only-refusal";
import { useTenantToday } from "@/lib/tenant-timezone";
import { mirrorRefusalWords } from "../../../invoices/[id]/edit/_components/mirror-edit";

type Refusal = { at: "order" | "delivery" | "form"; text: string };

function refusalOf(err: unknown, sentDay: string): Refusal | null {
  const data = (err as { response?: { data?: Record<string, unknown> } }).response?.data;
  if (data?.code === API_ERROR_CODES.DELIVERY_DATE_IN_PAST)
    return { at: "delivery", text: "That day has passed. Pick today or a later date." };
  if (data?.policy === "OFFICE" && sentDay > String(data.max))
    return { at: "order", text: "That day is still to come. Pick today or an earlier day." };
  // Regulated goods: the server's sentence names the months.
  const order = mirrorRefusalWords(err, false) ?? orderDateRefusalCopy(err, sentDay);
  if (order) return { at: "order", text: order };
  const text = ownedErrorLine(err, () => "The dates were not saved. Try again.");
  return text ? { at: "form", text } : null;
}

export function OrderDatesModal({
  order,
  orderDay: storedOrder,
  onClose,
  returnFocus,
}: {
  order: Order;
  /** The day the order counts as sold now; "" while it is not known. */
  orderDay: string;
  onClose: () => void;
  returnFocus: React.RefObject<HTMLElement | null>;
}) {
  const { toast } = useToast();
  const patch = usePatchOrderDates();
  const today = useTenantToday();
  const storedDelivery = calendarDateFromIso(order.requestedDeliveryDate);
  const [orderDay, setOrderDay] = React.useState(storedOrder);
  const [delivery, setDelivery] = React.useState(storedDelivery);
  const [refusal, setRefusal] = React.useState<Refusal | null>(null);

  const orderMoved = !!orderDay && orderDay !== storedOrder;
  const deliveryMoved = delivery !== storedDelivery;
  const following = (order.invoices ?? [])
    .filter(
      (i) =>
        orderMoved &&
        !["VOID", "WRITTEN_OFF"].includes(i.status) &&
        calendarDateFromIso(i.issueDate) === storedOrder,
    )
    .map((i) => i.invoiceNumber);

  const range = today && orderDateRange(today, order.counterSale ? "COUNTER" : "OFFICE");

  const save = () => {
    setRefusal(null);
    patch.mutate(
      {
        id: order.id,
        ...(orderMoved && { orderDate: orderDay }),
        ...(deliveryMoved && { requestedDeliveryDate: delivery || null }),
      },
      {
        onSuccess: ({ invoices }) => {
          const moved = invoices.map((i) => {
            const due = i.dueDate ? `, due ${longDay(calendarDateFromIso(i.dueDate))}` : "";
            return `${i.invoiceNumber} is dated ${longDay(calendarDateFromIso(i.issueDate))}${due}.`;
          });
          toast({
            title: "Dates saved",
            description: moved.join(" ") || undefined,
            variant: "success",
          });
          onClose();
        },
        onError: (err) => setRefusal(refusalOf(err, orderDay)),
      },
    );
  };
  const errorAt = (at: Refusal["at"]) => (refusal?.at === at ? refusal.text : undefined);

  return (
    <Modal
      open
      onClose={onClose}
      title="Order dates"
      className="max-w-sm"
      onCloseAutoFocus={(e) => {
        e.preventDefault();
        returnFocus.current?.focus();
      }}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={patch.isPending}>
            Cancel
          </Button>
          <Button onClick={save} loading={patch.isPending} disabled={!orderMoved && !deliveryMoved}>
            Save
          </Button>
        </>
      }
    >
      <div className="space-y-4 text-sm text-navy">
        <div className="space-y-1" role={errorAt("order") && "alert"}>
          <Input
            type="date"
            label="Order date"
            className="h-11"
            {...(range || {})}
            value={orderDay}
            onChange={(e) => setOrderDay(e.target.value)}
            error={errorAt("order")}
          />
          {following.length > 0 && (
            <p>
              {new Intl.ListFormat("en").format(following)}{" "}
              {following.length > 1
                ? "move to this day too. Their due dates follow their terms."
                : "moves to this day too. Its due date follows its terms."}
            </p>
          )}
        </div>
        <div className="space-y-1" role={errorAt("delivery") && "alert"}>
          <Input
            type="date"
            label="Delivery date"
            className="h-11"
            value={delivery}
            onChange={(e) => setDelivery(e.target.value)}
            error={errorAt("delivery")}
          />
          {deliveryMoved && order.routeRunId && order.status !== "DELIVERED" && (
            <p>This order stays on its route. Take it off on the route&apos;s page if needed.</p>
          )}
        </div>
        {errorAt("form") && (
          <p role="alert" className="font-medium text-danger">
            {errorAt("form")}
          </p>
        )}
      </div>
    </Modal>
  );
}
