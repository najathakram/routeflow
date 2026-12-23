"use client";

import * as React from "react";
import { cn } from "@routeflow/ui/web";

/**
 * W-2854: the optional reason beside a staff price. A quiet link until it is tapped; nothing is ever required.
 * The caller mounts it only for a line with a staff price or a stored reason, keyed by the line.
 */
export function PriceReason({
  value,
  onChange,
  className,
  productName,
}: {
  value?: string | null;
  onChange: (reason: string) => void;
  className?: string;
  /** For screen readers, which hear many of these on one screen. */
  productName?: string | null;
}) {
  const [open, setOpen] = React.useState(false);
  const who = productName ? `, ${productName}` : "";

  if (!open)
    return (
      <button
        type="button"
        aria-expanded={false}
        aria-label={value ? `Reason: ${value}${who}, edit` : `Add a reason${who}`}
        title={value || undefined}
        onClick={() => setOpen(true)}
        className={cn(
          "min-w-0 max-w-full truncate text-left text-xs text-brand-600 underline-offset-2 hover:underline max-lg:min-h-11",
          className,
        )}
      >
        {value ? `Reason: ${value}` : "Add a reason"}
      </button>
    );

  return (
    <label
      className={cn("flex min-w-0 basis-full flex-col gap-0.5 text-xs text-navy/70", className)}
    >
      <span>Reason (optional)</span>
      <input
        type="text"
        autoFocus
        maxLength={200}
        value={value ?? ""}
        onChange={(e) => onChange(e.target.value)}
        placeholder="e.g. dented cans"
        aria-label={`Reason, optional${who}`}
        className="w-full rounded border border-surface-border bg-white px-2 py-1 text-navy outline-none placeholder:text-navy/40 focus:ring-1 focus:ring-brand-500 max-lg:h-11"
      />
    </label>
  );
}
