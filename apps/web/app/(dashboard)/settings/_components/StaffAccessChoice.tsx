"use client";

import * as React from "react";
import { STAFF_ACCESS_VALUES, type StaffAccess } from "@routeflow/types";
import { STAFF_ACCESS_COPY as COPY, type GivenAccess } from "@/lib/staff-access";
import { useInvoiceFirstRead } from "@/lib/invoice-first-business";
import { MiniSwitch } from "./MiniSwitch";

/** W-3531: which ready-made access a person has. Used by Feature access and Add user. */
export function StaffAccessChoice({
  value: { access, mayChangePrices: prices },
  onChange,
}: {
  value: GivenAccess;
  onChange: (change: Partial<GivenAccess>) => void;
}) {
  const name = React.useId();
  const { invoiceFirst, loading } = useInvoiceFirstRead();
  const detail = [COPY.prices.detail, !invoiceFirst && !loading && COPY.prices.onOrders]
    .filter(Boolean)
    .join(" ");
  return (
    <fieldset className="space-y-2">
      <legend className="mb-1.5 text-sm font-medium text-navy/80">{COPY.heading}</legend>
      {STAFF_ACCESS_VALUES.map((v) => (
        <label
          key={v}
          className="flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border border-surface-border p-3 text-sm has-[:checked]:border-brand-500"
        >
          <input
            type="radio"
            name={name}
            checked={access === v}
            onChange={() => onChange({ access: v })}
            aria-describedby={`${name}-${v}`}
            aria-label={COPY.choices[v].label}
            className="mt-0.5"
          />
          <span className="min-w-0">
            <span className="block font-medium text-navy">{COPY.choices[v].label}</span>
            <span id={`${name}-${v}`} className="block text-xs text-navy/70">
              {COPY.choices[v].detail}
            </span>
          </span>
        </label>
      ))}
      {access !== "EVERYTHING" && prices !== undefined && (
        <div className="flex items-start justify-between gap-4 p-3">
          {/* the switch itself says both to a screen reader */}
          <div aria-hidden className="min-w-0">
            <p className="text-sm font-medium text-navy">{COPY.prices.label}</p>
            <p className="text-xs text-navy/70">{detail}</p>
          </div>
          <MiniSwitch
            checked={prices}
            onToggle={() => onChange({ mayChangePrices: !prices })}
            ariaLabel={COPY.prices.label}
            description={detail}
          />
        </div>
      )}
      <p role="status" className="text-xs text-navy/70">
        {access !== "EVERYTHING" && COPY.limitedNote(prices)}
      </p>
    </fieldset>
  );
}

/** Beside a person's role in the team table; nothing for "Everything". */
export function StaffAccessBadge({ access }: { access?: StaffAccess }) {
  const label = access && access !== "EVERYTHING" && COPY.choices[access]?.label;
  if (!label) return null; // also an access this web does not know yet
  return (
    <span className="inline-block rounded-full bg-brand-50 px-2 py-0.5 text-xs font-medium text-brand-600">
      {label}
    </span>
  );
}
