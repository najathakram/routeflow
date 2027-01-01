"use client";

// W-1188: what an order shows about its date. With a chosen day that differs from the day it was entered (the tenant's
// calendar, `orderDateDrift`), the header says it ONCE: "Dated Fri, Nov 6 · entered Mon, Nov 9, 4:12 PM". Otherwise the page
// keeps its plain "Created …" line and "Order date" pill. Own file: the order page is at its size ceiling.
import * as React from "react";
import { Calendar } from "lucide-react";
import { orderDateDrift, tenantDayOf } from "@routeflow/pricing";
import { cn, TAP_TARGET } from "@routeflow/ui/web";
import type { Order } from "@/lib/api/orders";
import { calendarDateFromIso } from "@/lib/calendar-date";
import { formatSaleDayTime } from "@/lib/counter-receipt";
import { dayLabel } from "@/lib/natural-date";
import { useTenantTimeZone } from "@/lib/tenant-timezone";
import { formatDateOnly } from "../order-detail-helpers";
import { OrderDatesModal } from "./OrderDatesModal";

interface Props {
  createdAt: string;
  orderDate?: string | null;
}

function useDatedPair({ createdAt, orderDate }: Props) {
  const zone = useTenantTimeZone();
  // The zone decides which day an instant is on: until it is known the plain lines show, never a guess in UTC.
  const drift = zone ? orderDateDrift(orderDate, createdAt, zone) : null;
  if (!drift || !zone) return null;
  const chosen = `${dayLabel(drift.day, drift.enteredDay)}${drift.direction === "FORWARD" ? " (future)" : ""}`;
  return { chosen, entered: formatSaleDayTime(createdAt, zone) };
}

export function OrderDateHeader(props: Props) {
  const pair = useDatedPair(props);
  if (pair) {
    return (
      <span
        data-testid="order-dated-line"
        className="inline-flex items-center gap-1.5 text-sm font-medium text-navy"
      >
        <Calendar className="h-3.5 w-3.5 text-navy/40" aria-hidden />
        Dated {pair.chosen} · entered {pair.entered}
      </span>
    );
  }
  return (
    <>
      <span>
        Created{" "}
        {new Date(props.createdAt).toLocaleDateString("en-US", {
          month: "short",
          day: "numeric",
          year: "numeric",
        })}
      </span>
      {props.orderDate && (
        <span className="inline-flex h-6 items-center gap-1.5 rounded-full border border-surface-border bg-white px-2.5 text-xs font-medium text-navy">
          <Calendar className="h-3.5 w-3.5 text-navy/40" />
          Order date: {formatDateOnly(props.orderDate)}
        </span>
      )}
    </>
  );
}

/** The Summary's two days, each with an Edit link for the office; one dialog changes both (W-3627). */
export function OrderDateRows({ order, staff }: { order: Order; staff: boolean }) {
  const zone = useTenantTimeZone();
  const pair = useDatedPair(order);
  const [open, setOpen] = React.useState(false);
  const opener = React.useRef<HTMLButtonElement | null>(null);
  // With no day of its own the order counts as sold the day it was entered; "" until the zone says which day that is.
  const orderDay =
    calendarDateFromIso(order.orderDate) ||
    (zone ? tenantDayOf(new Date(order.createdAt), zone) : "");
  const rows = [
    {
      label: "Order date",
      value: pair
        ? `${pair.chosen} · entered ${pair.entered}`
        : orderDay && formatDateOnly(orderDay),
      testId: pair ? "order-dated-row" : undefined,
    },
    {
      label: "Delivery date",
      value: order.requestedDeliveryDate && formatDateOnly(order.requestedDeliveryDate),
    },
  ];
  return (
    <>
      {rows.map(({ label, value, testId }) => (
        <div key={label} className="flex items-center justify-between gap-3" data-testid={testId}>
          <dt className="text-navy/70">{label}</dt>
          <dd className="flex items-center gap-2 text-right font-medium text-navy">
            {value || "Not set"}
            {staff && (
              <button
                type="button"
                aria-label={`Edit ${label.toLowerCase()}`}
                className={cn(
                  TAP_TARGET,
                  "-my-3 text-xs font-medium text-brand-700 hover:underline",
                )}
                onClick={(e) => {
                  opener.current = e.currentTarget;
                  setOpen(true);
                }}
              >
                Edit
              </button>
            )}
          </dd>
        </div>
      ))}
      {open && (
        <OrderDatesModal
          order={order}
          orderDay={orderDay}
          onClose={() => setOpen(false)}
          returnFocus={opener}
        />
      )}
    </>
  );
}
