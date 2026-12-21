"use client";

import * as React from "react";
import { Modal } from "@routeflow/ui/web";
import type { resolveProductByCode } from "@/lib/barcode-resolve";
import { displayProductName } from "@/lib/product-display";
import { PASTE_LIST_COPY as COPY } from "./paste-list-copy";
import { usePasteList, type PasteAddLine, type PasteRowView } from "./use-paste-list";

interface Props {
  open: boolean;
  text: string;
  onTextChange: (text: string) => void;
  /** Closes the dialog; the text stays (Cancel, Escape, the X). */
  onClose: () => void;
  addLine: PasteAddLine;
  tierFor: (productId: string) => number;
  lines: ReadonlyArray<{ productId: string; unitLabel?: string }>;
  /** After lines were added: the order modal drops its single-pick Undo. */
  onAdded: () => void;
  resolveCode?: typeof resolveProductByCode;
  debounceMs?: number;
}

const TARGET =
  "inline-flex min-h-[44px] items-center justify-center rounded px-3 text-sm font-medium";

function MatchedRow({ row }: { row: PasteRowView }) {
  return (
    <li className="space-y-0.5 py-2" data-testid="paste-row-ready">
      <p className="text-sm font-medium text-navy">{displayProductName(row.product)}</p>
      <p className="text-xs text-navy/70">
        <span data-testid="row-sku">{row.product?.sku}</span>
        {" · "}
        <span>{COPY.matchedOn(row.matchedBy ?? "")}</span>
      </p>
      <p className="text-sm text-navy">{row.text}</p>
      {row.usual && <p className="text-xs text-amber-700">{COPY.usualUnit(row.usual)}</p>}
      {row.listedTwice && <p className="text-xs text-navy/70">{row.listedTwice}</p>}
      {row.onOrder && <p className="text-xs text-navy/70">{COPY.onOrder}</p>}
    </li>
  );
}

export function PasteListDialog({
  open,
  text,
  onTextChange,
  onClose,
  addLine,
  tierFor,
  lines,
  onAdded,
  resolveCode,
  debounceMs,
}: Props) {
  const list = usePasteList({
    text,
    open,
    addLine,
    tierFor,
    lines,
    onAdded,
    onDone: () => {
      onTextChange("");
      onClose();
    },
    resolveCode,
    debounceMs,
  });
  const matched = list.rows.filter((r) => r.status === "ready");
  const waiting = list.rows.filter((r) => r.status === "checking" || r.waitingUnit);
  const unmatched = list.rows.filter((r) => r.status === "unmatched");
  const canAdd = !list.busy && !list.stale && list.readyCount > 0;
  const settled = !list.busy && !list.stale && list.rows.length > 0;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={COPY.title}
      description={COPY.description}
      // Escape closes only this window; Create Order underneath stays open and keeps its order.
      onEscapeKeyDown={(e) => {
        e.preventDefault();
        onClose();
      }}
      footer={
        // Enter on a footer button must reach the button, not the order form underneath (it cancels Enter).
        <div className="flex justify-end gap-2" onKeyDown={(e) => e.stopPropagation()}>
          <button
            type="button"
            onClick={onClose}
            className={`${TARGET} border border-surface-border bg-white text-navy hover:bg-surface-raised`}
          >
            {COPY.cancel}
          </button>
          <button
            type="button"
            disabled={!canAdd}
            onClick={list.confirm}
            className={`${TARGET} bg-brand-500 text-white hover:bg-brand-600 disabled:cursor-not-allowed disabled:opacity-50`}
          >
            {COPY.addLines(list.readyCount)}
          </button>
        </div>
      }
    >
      {/* A key here must not reach the order form underneath (Ctrl+Enter there creates the order). */}
      <div className="space-y-3" onKeyDown={(e) => e.stopPropagation()}>
        <p className="text-xs text-navy/70">{COPY.help}</p>
        <textarea
          value={text}
          onChange={(e) => onTextChange(e.target.value)}
          placeholder={COPY.placeholder}
          aria-label={COPY.textareaLabel}
          rows={5}
          autoFocus
          className="w-full rounded border border-surface-border bg-white p-2 font-mono text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
        />
        <p aria-live="polite" data-testid="paste-announce" className="sr-only">
          {settled
            ? COPY.announce(
                list.readyCount,
                list.rows.filter((r) => r.status === "unmatched").length,
              )
            : ""}
        </p>
        {list.tooMany && (
          <p role="alert" className="text-sm text-danger">
            {COPY.tooMany}
          </p>
        )}
        {list.checking > 0 && (
          <p role="status" className="text-xs text-navy/70">
            {COPY.checking(list.checking)}
          </p>
        )}
        {list.usualCount > 0 && (
          <p role="note" className="rounded bg-amber-50 p-2 text-xs text-amber-900">
            {COPY.usualRows(list.usualCount)}
          </p>
        )}
        {(matched.length > 0 || waiting.length > 0) && (
          <ul className="divide-y divide-surface-border">
            {matched.map((row) => (
              <MatchedRow key={row.key} row={row} />
            ))}
            {waiting
              .filter((r) => r.waitingUnit)
              .map((row) => (
                <li key={row.key} className="py-2 text-xs text-navy/70">
                  {displayProductName(row.product)} · {COPY.checkingUnit}
                </li>
              ))}
          </ul>
        )}
        {unmatched.length > 0 && (
          <div className="space-y-1">
            <p className="text-xs font-semibold text-navy">
              {COPY.notAddedHeading(unmatched.length)}
            </p>
            <ul className="divide-y divide-surface-border">
              {unmatched.map((row) => (
                <li key={row.key} className="flex flex-wrap items-center gap-x-2 py-2 text-sm">
                  <span className="font-mono text-navy">{row.code}</span>
                  <span className="text-navy/70">{row.reason}</span>
                  {row.canRetry && (
                    <button
                      type="button"
                      onClick={list.retry}
                      className="inline-flex min-h-[44px] items-center font-medium text-brand-500 hover:underline"
                    >
                      {COPY.tryAgain}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Modal>
  );
}
