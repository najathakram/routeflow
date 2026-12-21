"use client";

import * as React from "react";
import { ClipboardPaste } from "lucide-react";
import { PASTE_LIST_COPY as COPY } from "./paste-list-copy";
import { PasteListDialog } from "./PasteListDialog";
import type { PasteAddLine } from "./use-paste-list";

interface Props {
  addLine: PasteAddLine;
  tierFor: (productId: string) => number;
  lines: ReadonlyArray<{ productId: string; unitLabel?: string }>;
  /** null: no customer yet; false: their prices are still loading. */
  ready: boolean | null;
  /** The customer's price-history read: when it failed the button stays closed with a retry (L-341). */
  history: { isError: boolean; data?: unknown; refetch: () => unknown };
  onAdded: () => void;
}

/**
 * One line under the product search at every width. It stays closed until the customer's prices have settled: a line
 * added earlier would be priced at list. It owns the open state and the pasted text, so Cancel keeps the text.
 */
export function PasteListButton({ addLine, tierFor, lines, ready, history, onAdded }: Props) {
  // an error with no data to fall back on: a stale read still prices correctly, a missing one would price at list
  const failed = ready !== null && history.isError && !history.data;
  const [open, setOpen] = React.useState(false);
  const [text, setText] = React.useState("");
  const hint =
    ready === null
      ? COPY.needCustomer
      : failed
        ? COPY.pricesFailed
        : ready === false
          ? COPY.pricesLoading
          : null;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <button
        type="button"
        disabled={ready !== true || failed}
        onClick={() => setOpen(true)}
        // The order form around this button cancels Enter before the click: Enter opens here, once.
        onKeyDown={(e) => {
          if (e.key !== "Enter" || e.ctrlKey || e.metaKey || e.altKey) return;
          e.preventDefault();
          e.stopPropagation();
          setOpen(true);
        }}
        className="inline-flex min-h-[44px] items-center gap-1.5 rounded border border-surface-border bg-white px-3 text-sm font-medium text-navy transition-colors hover:bg-surface-raised disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-[36px]"
      >
        <ClipboardPaste className="h-3.5 w-3.5" aria-hidden />
        {COPY.button}
      </button>
      {hint && <span className="text-xs text-navy/70">{hint}</span>}
      {failed && (
        <button
          type="button"
          onClick={() => void history.refetch()}
          className="inline-flex min-h-[44px] items-center text-xs font-medium text-brand-500 hover:underline sm:min-h-0"
        >
          {COPY.tryAgain}
        </button>
      )}
      <PasteListDialog
        open={open}
        text={text}
        onTextChange={setText}
        onClose={() => setOpen(false)}
        addLine={addLine}
        tierFor={tierFor}
        lines={lines}
        onAdded={onAdded}
      />
    </div>
  );
}
