"use client";

import * as React from "react";
import { MOBILE_FIELD_LABEL } from "../../../new/row-grid";
import type { LineItemState } from "./edit-body";

/**
 * W-2653: a charge's name, in the product search's place. Same height and focus ring as the row's other fields. W-3164:
 * also the words of a stored line; one left empty gets its stored text back. Only an empty field takes the focus.
 */
export function ChargeNameField({
  value,
  onChange,
  label = "Charge name",
  of,
  autoFocus = !value,
}: {
  value: string;
  onChange: (name: string) => void;
  label?: string;
  /** The line it belongs to, for screen readers. */
  of?: string;
  autoFocus?: boolean;
}) {
  const [stored] = React.useState(value);
  return (
    <label className="block w-full">
      <span className={MOBILE_FIELD_LABEL}>{label}</span>
      <input
        type="text"
        aria-label={of ? `${label}, ${of}` : label}
        placeholder={label}
        maxLength={256}
        autoFocus={autoFocus}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={() => !value.trim() && stored && onChange(stored)}
        className="h-9 w-full rounded border border-surface-border bg-white px-2 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-1 focus:ring-brand-500 max-md:h-11"
      />
    </label>
  );
}

/** W-3164: the lines without what only the invoice holds: a product's words (a charge's name is the order's too). */
export const orderPart = (lines: readonly LineItemState[] = []) =>
  lines.map((it) => (it.productId ? { ...it, description: "" } : it));

/** W-3164: the invoice's own words for a stored product line of a sent sale: a quiet link until it is tapped. */
export function LineWording({
  item,
  onChange,
}: {
  item: LineItemState;
  onChange: (key: string, patch: Partial<LineItemState>) => void;
}) {
  const [was, setWas] = React.useState<string>();
  if (!item.id || !item.orderItemId || !item.productId) return null;
  if (was === undefined)
    return (
      <button
        type="button"
        aria-label={`Change the wording, ${item.description}`}
        onClick={() => setWas(item.description)}
        className="text-left text-xs text-brand-600 underline-offset-2 hover:underline max-lg:min-h-11"
      >
        Change the wording
      </button>
    );
  return (
    <ChargeNameField
      autoFocus
      label="Wording"
      of={was}
      value={item.description}
      onChange={(description) => onChange(item.key, { description })}
    />
  );
}

/** W-3164: what can't change on a line of a sale, sent or still a draft. */
export const fixedWhy = (sent: boolean) =>
  sent
    ? "Tax stays as billed on a sent sale."
    : "Wording can be changed once the invoice is sent. Tax can't be changed here.";
