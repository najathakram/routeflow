"use client";

// W-3627: the order day and the delivery day of a saved order, in one dialog. The server moves the invoices and judges
// every day; the dialog says beforehand what will move, and puts a refusal beside the day it is about.
import * as React from "react";
import { Button, Input, Modal, useToast } from "@routeflow/ui/web";
import { orderDateRange } from "@routeflow/pricing";
import { API_ERROR_CODES, isTerminalOrderStatus } from "@routeflow/types";
import { usePatchOrderDates, type Order } from "@/lib/api/orders";
import { calendarDateFromIso } from "@/lib/calendar-date";
import { orderDateRefusalCopy } from "@/lib/counter-order-date";
import { outcomeUnknown, UNCONFIRMED_COPY } from "@/lib/credit-note-error-copy";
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
  const text = ownedErrorLine(err, () =>
    outcomeUnknown(err) ? UNCONFIRMED_COPY : "The dates were not saved. Try again.",
  );
  return text ? { at: "form", text } : null;
}

/** 12/05/27 is the year 0027 to the browser. Read so here; the field keeps it, or typing 2027 would be cut short. */
const inCentury = (day: string) => day.replace(/^00/, "20");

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
  // What the fields held when the dialog opened. The page reads the order again behind it, and a day someone else changed
  // meanwhile is not a change made here.
  const [opened] = React.useState({ order: storedOrder, delivery: storedDelivery });
  const [orderTyped, setOrderTyped] = React.useState(opened.order);
  const [deliveryTyped, setDeliveryTyped] = React.useState(opened.delivery);
  const [halfTyped, setHalfTyped] = React.useState(false);
  const [refusal, setRefusal] = React.useState<Refusal | null>(null);

  const [orderDay, delivery] = [inCentury(orderTyped), inCentury(deliveryTyped)];
  const orderMoved = !!orderDay && orderDay !== opened.order;
  const deliveryMoved = delivery !== opened.delivery;
  const following = (order.invoices ?? [])
    .filter(
      (i) =>
        orderMoved &&
        refusal?.at !== "order" &&
        orderDay !== storedOrder &&
        !["VOID", "WRITTEN_OFF"].includes(i.status) &&
        calendarDateFromIso(i.issueDate) === storedOrder,
    )
    .map((i) => i.invoiceNumber);

  const changed = (at: Refusal["at"]) => setRefusal((r) => (r?.at === at ? null : r));
  // A half typed day has the value "" and raises no change event, only key-ups; `badInput` tells it from an empty field.
  const readDelivery = ({ currentTarget: f }: React.SyntheticEvent<HTMLInputElement>) => {
    if (f.value !== deliveryTyped) changed("delivery"); // a Tab is a key-up too
    setDeliveryTyped(f.value);
    setHalfTyped(f.validity.badInput);
  };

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
          <Button
            onClick={save}
            loading={patch.isPending}
            disabled={halfTyped || (!orderMoved && !deliveryMoved)}
          >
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
            value={orderTyped}
            onChange={(e) => {
              changed("order");
              setOrderTyped(e.target.value);
            }}
            error={errorAt("order")}
          />
          {following.length > 0 && (
            <p>
              {new Intl.ListFormat("en").format(following)}{" "}
              {following.length > 1
                ? "move to this day too. Their due dates move too, unless they were typed by hand."
                : "moves to this day too. Its due date moves too, unless it was typed by hand."}
            </p>
          )}
        </div>
        <div className="space-y-1" role={errorAt("delivery") && "alert"}>
          <Input
            type="date"
            label="Delivery date"
            className="h-11"
            value={deliveryTyped}
            onChange={readDelivery}
            onKeyUp={readDelivery}
            error={errorAt("delivery")}
          />
          {deliveryMoved && order.routeRunId && !isTerminalOrderStatus(order.status) && (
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
