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
 * so nobody picks a day and then presses the button that tells the customer.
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
  const [picked, setPicked] = React.useState<string>();
  const dayId = React.useId();
  const qc = useQueryClient();
  const invoiceMissing = useInvoiceMissing();
  const update = useUpdateOrderStatus({ localErrorToast: (e) => !!savedWithoutInvoice(e) });
  if (!back) return children;

  const shipped = back.basis === "shipped";
  const day = picked ?? back.day;
  const allVoid = !!order.invoices?.length && order.invoices.every((i) => i.status === "VOID");
  const after = `The customer gets no message.${allVoid ? " The invoice was voided, so this makes a new draft." : ""}`;
  // The server keeps the day inside the same two ends, so the field never shows one it would not use.
  const keepInside = () =>
    setPicked(!day ? back.day : day < back.min ? back.min : day > back.max ? back.max : day);
  const press = () =>
    update.mutate(
      {
        id: order.id,
        status: "DELIVERED",
        backToDelivered: true,
        deliveredOn: back.basis === "recorded" ? undefined : day || back.day,
      },
      {
        onSuccess: onDelivered,
        onError: (e) => {
          if (!invoiceMissing(e, onDelivered))
            void qc.invalidateQueries({ queryKey: ["orders", order.id] });
        },
      },
    );

  const row = (
    <div
      data-tier={day ? "primary" : "secondary"}
      className={`flex basis-full flex-wrap items-center gap-x-3 gap-y-2 ${shipped ? "order-2" : "order-first"}`}
    >
      {(!shipped || day) && (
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
      {back.basis === "recorded" ? (
        <p className="text-sm text-navy/70">
          {`Delivered on ${fmtCalendarDate(back.day)}, as before. ${after}`}
        </p>
      ) : (
        <div className="flex flex-wrap items-center gap-2 text-sm text-navy/70">
          {!shipped && <p>The delivery day wasn&apos;t recorded.</p>}
          <label htmlFor={dayId}>{shipped ? "Delivered on an earlier day?" : "Delivered on"}</label>
          <input
            id={dayId}
            type="date"
            min={back.min}
            max={back.max}
            value={day}
            onChange={(e) => setPicked(e.target.value)}
            onBlur={keepInside}
            className="h-11 w-40 rounded border border-surface-border px-3 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
          {(!shipped || day) && <p>{after}</p>}
        </div>
      )}
    </div>
  );
  return (
    <>
      {!(shipped && day) && children}
      {row}
    </>
  );
}
