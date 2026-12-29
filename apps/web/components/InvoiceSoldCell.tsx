"use client";

import * as React from "react";
import { wrapBetween } from "@routeflow/pricing";
import { cn } from "@routeflow/ui/web";
import type { Invoice } from "@/lib/api/invoices";

const FIRST = 2;

/** W-3656: what an invoice sold, in a list: two products, then "+3 more" opens the rest in the row, never the invoice. */
export function InvoiceSoldCell({ inv, card }: { inv: Invoice; card?: boolean }) {
  const [open, setOpen] = React.useState(false);
  if (!inv.sold) return <p className="text-sm text-navy/70">Open to see the lines</p>;
  if (!inv.sold.length) return null;
  const more = inv.sold.length - FIRST;
  const word = open ? "Show less" : `+${more} more`;
  return (
    // w-0 min-w-full: a long name never widens the table
    <div className="w-0 min-w-full text-sm text-navy">
      <ul>
        {(open ? inv.sold : inv.sold.slice(0, FIRST)).map(({ name, headline }, i) => (
          <li key={i} className="flex gap-1">
            <span title={name} className={open ? "min-w-0 break-words" : "truncate"}>
              {name}
            </span>
            <span className="max-w-[65%] shrink-0 tabular-nums"> · {wrapBetween(headline)}</span>
          </li>
        ))}
      </ul>
      {more > 0 && (
        <button
          type="button"
          aria-expanded={open}
          aria-label={`${word}, what was sold on ${inv.invoiceNumber}`}
          onClick={(e) => {
            e.stopPropagation();
            setOpen(!open);
          }}
          className={cn(
            "relative z-10 text-xs font-medium text-navy/70 underline-offset-2 hover:text-navy hover:underline",
            card && "min-h-[44px] min-w-[44px] text-left",
          )}
        >
          {word}
        </button>
      )}
    </div>
  );
}
