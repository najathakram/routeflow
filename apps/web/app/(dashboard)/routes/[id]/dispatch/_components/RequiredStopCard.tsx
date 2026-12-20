"use client";

import { orderLineName } from "@/lib/product-display";
import * as React from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  DoorOpen,
  MapPin,
  Package2,
  Phone,
} from "lucide-react";
import { badgeStatusLabel, cn } from "@routeflow/ui/web";
import type { RunPackingStop } from "@/lib/api/routes";
import { stopMapsUrl } from "../../../my-runs/StopSheet";

// ─── Stop card (required) ─────────────────────────────────────────────────────
//
// Ledger "Live Dispatch" stop node: a numbered circle (accent when the stop is
// in progress, otherwise the brand node) connected down a hairline spine, the
// customer name in ink-900, address/meta in ink-400, status pills to the side.

const STOP_LINK =
  "inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-ctl border border-line-strong bg-white px-3 text-xs font-semibold text-brand-700 shadow-card transition-colors hover:bg-surface-raised";

export function RequiredStopCard({
  stop,
  isLast,
  onAtDoorActions,
}: {
  stop: RunPackingStop;
  isLast: boolean;
  onAtDoorActions?: (stop: RunPackingStop) => void;
}) {
  const [expanded, setExpanded] = React.useState(false);
  const totalItems = stop.orders.reduce(
    (sum, o) => sum + o.lineItems.reduce((s, li) => s + Number(li.qty), 0),
    0,
  );
  const isArrived = stop.status === "IN_PROGRESS";
  // W-2083: the phone and the maps link the driver's own stop sheet uses, so the office can ring or route from the card.
  const phone = stop.customer?.phone?.trim();
  const mapsUrl = stop.customerAddress ? stopMapsUrl(stop) : null;

  return (
    <div className="relative flex gap-3.5">
      {/* Timeline node + spine */}
      <div className="relative flex flex-col items-center">
        <div
          className={cn(
            "z-[1] flex h-7 w-7 shrink-0 items-center justify-center rounded-full font-mono text-[11px] font-bold",
            isArrived
              ? "bg-brand-500 text-white shadow-[0_0_0_4px_var(--accent-soft)]"
              : "bg-brand-500 text-white",
          )}
        >
          {stop.stopNumber}
        </div>
        {!isLast && <div className="w-px flex-1 bg-line-strong" />}
      </div>

      {/* Body */}
      <div className="min-w-0 flex-1 pb-3">
        <button
          className="flex w-full items-start gap-3 text-left"
          onClick={() => setExpanded((v) => !v)}
        >
          <div className="min-w-0 flex-1">
            <p className="text-[13.5px] font-semibold text-navy">
              {stop.customer?.businessName ?? "Unknown customer"}
            </p>
            {stop.customerAddress && (
              <p className="mt-0.5 text-xs text-navy/70">
                {stop.customerAddress.line1}, {stop.customerAddress.city},{" "}
                {stop.customerAddress.state}
              </p>
            )}
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1 rounded-full bg-brand-50 px-2.5 py-0.5 text-[11px] font-semibold uppercase tracking-[0.03em] text-brand-700">
                <CheckCircle2 className="h-3 w-3" />
                {stop.orders.length} order{stop.orders.length !== 1 ? "s" : ""}
              </span>
              <span className="text-xs text-navy/70">
                {totalItems % 1 === 0 ? totalItems : totalItems.toFixed(2)} items to deliver
              </span>
              {stop.customer?.deliveryWindowStart && stop.customer?.deliveryWindowEnd && (
                <span className="inline-flex items-center gap-1 rounded-full bg-warning-bg px-2.5 py-0.5 text-[11px] font-semibold uppercase tracking-[0.03em] text-[#B45309]">
                  <Clock className="h-3 w-3" />
                  {stop.customer.deliveryWindowStart}–{stop.customer.deliveryWindowEnd}
                </span>
              )}
            </div>
          </div>
          {isArrived && (
            <span className="mt-0.5 inline-flex shrink-0 items-center gap-1.5 rounded-full bg-accent-soft px-2.5 py-0.5 text-[11px] font-semibold uppercase tracking-[0.03em] text-accent-deep">
              <span className="h-1.5 w-1.5 rounded-full bg-current" />
              Arrived
            </span>
          )}
          {expanded ? (
            <ChevronDown className="mt-0.5 h-4 w-4 shrink-0 text-navy/30" />
          ) : (
            <ChevronRight className="mt-0.5 h-4 w-4 shrink-0 text-navy/30" />
          )}
        </button>

        {isArrived && onAtDoorActions && (
          <div className="no-print mt-2.5">
            <button
              onClick={(e) => {
                e.stopPropagation();
                onAtDoorActions(stop);
              }}
              className="flex items-center gap-1.5 rounded-ctl border border-line-strong bg-white px-2.5 py-1.5 text-xs font-semibold text-brand-700 shadow-card transition-colors hover:bg-surface-raised"
            >
              <DoorOpen className="h-3.5 w-3.5" />
              At-door actions
            </button>
          </div>
        )}

        {(mapsUrl || phone) && (
          <div className="no-print mt-2.5 flex flex-wrap gap-2">
            {mapsUrl && (
              <a
                href={mapsUrl}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`Navigate to ${stop.customer?.businessName ?? "stop"}`}
                className={STOP_LINK}
              >
                <MapPin className="h-3.5 w-3.5" />
                Navigate
              </a>
            )}
            {phone && (
              <a
                href={`tel:${phone}`}
                aria-label={`Call ${stop.customer?.businessName ?? "customer"}`}
                className={STOP_LINK}
              >
                <Phone className="h-3.5 w-3.5" />
                Call
              </a>
            )}
          </div>
        )}

        {expanded && (
          <div className="mt-3 space-y-3 rounded-card border border-surface-border bg-surface-raised px-3.5 py-3">
            {stop.orders.map((order) => (
              <div key={order.id}>
                <p className="mb-1.5 flex flex-wrap items-center gap-1.5 text-xs font-semibold text-navy/70">
                  <Package2 className="h-3.5 w-3.5" />
                  {order.orderNumber ? `Order #${order.orderNumber}` : "Order"}{" "}
                  <span className="rounded bg-white px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-[0.03em] text-navy/70">
                    {badgeStatusLabel(order.status)}
                  </span>
                </p>
                <ul className="space-y-1 pl-4">
                  {order.lineItems.length > 0 ? (
                    order.lineItems.map((li) => (
                      <li
                        key={li.id}
                        className="flex items-center justify-between text-xs text-navy/80"
                      >
                        <span className="min-w-0 break-words pr-2">
                          {orderLineName(li) ?? "Product"}
                        </span>
                        <span className="font-mono tabular-nums font-medium text-navy">
                          ×{Number(li.qty) % 1 === 0 ? Number(li.qty) : Number(li.qty).toFixed(2)}
                        </span>
                      </li>
                    ))
                  ) : (
                    <li className="text-xs italic text-navy/70">No line items</li>
                  )}
                </ul>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
