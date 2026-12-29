"use client";

import * as React from "react";
import { STAFF_ACCESS_VALUES, type StaffAccess } from "@routeflow/types";
import { STAFF_ACCESS_COPY as COPY } from "@/lib/staff-access";

/** W-3531: which ready-made access a person has. Used by Feature access and Add user. */
export function StaffAccessChoice({
  value,
  onChange,
}: {
  value: StaffAccess;
  onChange: (next: StaffAccess) => void;
}) {
  const name = React.useId();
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
            checked={value === v}
            onChange={() => onChange(v)}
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
      <p role="status" className="text-xs text-navy/70">
        {value !== "EVERYTHING" && COPY.limitedNote}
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
