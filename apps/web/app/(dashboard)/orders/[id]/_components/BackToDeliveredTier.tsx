"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { CheckCircle2 } from "lucide-react";
import { savedWithoutInvoice } from "@routeflow/types";
import { Button } from "@routeflow/ui/web";
import { useUpdateOrderStatus, type Order } from "@/lib/api/orders";
import { fmtCalendarDate } from "@/lib/formatting";
import { useInvoiceMissing } from "./useInvoiceMissing";

/**
 * W-3761: the main action of a reopened order. A day the reopen wrote down is plain text; an older order shows the day it
 * will use in a date field. Full width on its own row, so the sentence stays readable at 390 px.
 * W-3828: on a shipped order (`children` = its "Mark delivered") a picked earlier day puts its own button in that one's place,
 * so nobody picks a day and then presses the button that tells the customer. The same while the day is half typed or outside
 * `min` to `max`: then neither button is offered, only the words that say how to go on.
 */
export function BackToDeliveredTier({
  order,
  onDelivered,
  children,
}: {
  order: Pick<Order, "id" | "invoices" | "backToDelivered">;
  onDelivered: () => void;
  children?: React.ReactNode;
}) {
  const back = order.backToDelivered;
  /** The field as the person left it: undefined = as offered, "" = a day that is not whole yet. */
  const [picked, setPicked] = React.useState<string>();
  const row = React.useRef<HTMLDivElement>(null);
  const field = React.useRef<HTMLInputElement>(null);
  const dayId = React.useId();
  const qc = useQueryClient();
  const invoiceMissing = useInvoiceMissing();
  const update = useUpdateOrderStatus({ localErrorToast: (e) => !!savedWithoutInvoice(e) });
  if (!back) return children;

  const shipped = back.basis === "shipped";
  const day = (picked ?? back.day).replace(/^00/, "20"); // 12/05/26 is the year 0026 to the browser
  const ready = picked === undefined ? !!day : day >= back.min && day <= back.max;
  const allVoid = !!order.invoices?.length && order.invoices.every((i) => i.status === "VOID");
  const after = `The customer gets no message.${allVoid ? " The invoice was voided, so this makes a new draft." : ""}`;
  // A half typed day has the value "" and raises no change event, only key-ups; `badInput` tells it from an empty field.
  const read = ({ currentTarget: f }: React.SyntheticEvent<HTMLInputElement>) => {
    const asOffered = !f.validity.badInput && (!f.value || f.value === back.day);
    setPicked(asOffered ? undefined : f.value);
  };
  // An iPhone's own Reset goes back to the day the field had when it was opened, so a phone needs this one.
  const clear = () => {
    if (field.current) field.current.value = ""; // half typed: React sees "" already and would leave it
    setPicked(undefined);
    row.current?.focus(); // not the field: that opens the phone's calendar
  };
  const press = () =>
    update.mutate(
      {
        id: order.id,
        status: "DELIVERED",
        backToDelivered: true,
        deliveredOn: back.basis === "recorded" ? undefined : day,
      },
      {
        onSuccess: onDelivered,
        onError: (e) => {
          if (!invoiceMissing(e, onDelivered))
            void qc.invalidateQueries({ queryKey: ["orders", order.id] });
        },
      },
    );

  return (
    <>
      {picked === undefined && !ready && children}
      <div
        ref={row}
        tabIndex={-1}
        data-tier={ready ? "primary" : "secondary"}
        className={`flex basis-full flex-wrap items-center gap-x-3 gap-y-2 text-sm text-navy/70 focus:outline-none ${shipped ? "order-2" : "order-first"}`}
      >
        {back.basis !== "recorded" && (
          <div className="flex flex-wrap items-center gap-2">
            {!shipped && <p>The delivery day wasn&apos;t recorded.</p>}
            <label htmlFor={dayId}>
              {shipped ? "Delivered on an earlier day?" : "Delivered on"}
            </label>
            <input
              ref={field}
              id={dayId}
              type="date"
              min={back.min}
              max={back.max}
              value={picked ?? back.day}
              onChange={read}
              onKeyUp={read}
              onBlur={(e) => (picked && ready ? setPicked(day) : read(e))}
              className="h-11 w-40 rounded border border-surface-border px-3 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
            />
            {picked !== undefined && (
              <Button size="sm" variant="ghost" className="h-11" onClick={clear}>
                Clear
              </Button>
            )}
          </div>
        )}
        {ready && (
          <Button
            size="sm"
            className="h-11 max-sm:w-full"
            leftIcon={<CheckCircle2 className="h-4 w-4" />}
            onClick={press}
            loading={update.isPending}
          >
            {shipped ? `Delivered on ${fmtCalendarDate(day)}` : "Back to delivered"}
          </Button>
        )}
        {ready && (
          <p>
            {back.basis === "recorded"
              ? `Delivered on ${fmtCalendarDate(day)}, as before. ${after}`
              : after}
          </p>
        )}
        {picked !== undefined && !ready && (
          <p role="status">
            {`Finish the day, or clear it. Any day from ${fmtCalendarDate(back.min)} to ${fmtCalendarDate(back.max)} works.`}
          </p>
        )}
      </div>
    </>
  );
}
