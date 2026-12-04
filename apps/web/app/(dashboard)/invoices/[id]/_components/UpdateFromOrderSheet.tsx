"use client";

import * as React from "react";
import Link from "next/link";
import { useQueryClient } from "@tanstack/react-query";
import { Button, Modal } from "@routeflow/ui/web";
import {
  API_ERROR_CODES,
  type UpdateFromOrderApply,
  type UpdateFromOrderChoice,
  type UpdateFromOrderFigures,
  type UpdateFromOrderNextStep,
  type UpdateFromOrderRefusal,
  type UpdateFromOrderRow,
} from "@routeflow/types";
import { fmt } from "@/lib/formatting";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import {
  isUnitAwareLine,
  parseUpdateFromOrderError,
  useApplyUpdateFromOrder,
  useUpdateFromOrderPreview,
  type LineChoices,
} from "@/lib/api/update-from-order";
import {
  UFO_REASON_COPY,
  UFO_UNIT_AWARE_COPY,
  updateFromOrderCopy,
} from "@/lib/update-from-order-copy";

/**
 * B1659 PR-C2 (decision 2026-12-04, beta re-cut A): review an order-linked DRAFT against its order, row by row. Nothing
 * is preselected; "Keep all invoice figures" answers DIFFERS rows only and the sheet then shows the new order total and
 * the lowered lines first (O-22); every total is the server's; a refusal shows fixed words and a control for its next
 * step (O-09). From the invoice page it applies on its own; from a refused order edit `onCommit` hands the block to the
 * order save (one request). Never sends the invoice.
 */
const CHOICE_LABEL: Record<UpdateFromOrderChoice, string> = {
  KEEP_INVOICE: "Keep invoice",
  USE_ORDER: "Use order",
  KEEP_AS_EXTRA: "Keep it and add it to the order",
  REMOVE: "Remove from invoice",
};
const NEXT_STEP: Record<UpdateFromOrderNextStep, [string, (inv: string, ord: string) => string]> = {
  OPEN_PAYMENTS: ["Open payments", (inv) => `/invoices/${inv}#payment-history`],
  CREDIT_MEMO: ["Open credit memos", () => "/credit-notes"],
  OPEN_ORDER: ["Open the order", (_inv, ord) => `/orders/${ord}`],
  OPEN_INVOICE: ["Open the invoice", (inv) => `/invoices/${inv}`],
};
const CHOOSE = new Set(["DIFFERS", "GROUP", "UNPAIRED"]);
const figs = (f: UpdateFromOrderFigures | null) =>
  f ? `${f.qty} at ${fmt(f.unitPrice)} (${fmt(f.subtotal)})` : "none";
const STEP_LINK =
  "inline-flex h-11 items-center rounded-md bg-navy px-4 text-sm font-medium text-white hover:bg-navy/90";

function Lines({ id, title, lines }: { id?: string; title: string; lines: string[] }) {
  if (lines.length === 0) return null;
  return (
    <div data-testid={id}>
      <p className="font-medium">{title}</p>
      {lines.map((l, i) => (
        <p key={i}>{l}</p>
      ))}
    </div>
  );
}

/**
 * L3: Keep invoice on a part-covered order writes no money back (the server's rolled-back write shows delta 0), so the
 * order line stays as it is. Said plainly on that row, never listed as lowered.
 */
function keepsOrderFigures(
  r: UpdateFromOrderRow,
  chosen: UpdateFromOrderChoice | undefined,
): boolean {
  return (
    chosen === "KEEP_INVOICE" &&
    r.choice === chosen &&
    r.orderDelta === 0 &&
    !!r.invoice &&
    !!r.order &&
    (r.invoice.subtotal !== r.order.subtotal || r.invoice.qty !== r.order.qty)
  );
}

/** One lowered order line, in money (the server's `orderDelta`), so a price-only change reads as plainly as a quantity one. */
const loweredLine = (r: UpdateFromOrderRow) =>
  `${r.description}: the order goes down ${fmt(-(r.orderDelta ?? 0))}`;

export interface UpdateFromOrderSheetProps {
  invoiceId: string;
  open: boolean;
  onClose: () => void;
  onUpdated?: () => void;
  commitLabel?: string;
  /** From a refused order edit: the order save carries the block instead of the standalone apply (C2-10). */
  onCommit?: (body: UpdateFromOrderApply) => void;
  /** The combined save's refusal, kept on the open sheet (C2-11). */
  error?: unknown;
}

export function UpdateFromOrderSheet(props: UpdateFromOrderSheetProps) {
  const { invoiceId, open, onClose, onUpdated, onCommit, error } = props;
  const [choices, setChoices] = React.useState<LineChoices>({});
  const [localError, setLocalError] = React.useState<unknown>(null);
  const {
    data: p,
    refetch,
    error: previewError,
  } = useUpdateFromOrderPreview(invoiceId, choices, open);
  const apply = useApplyUpdateFromOrder(invoiceId);
  const qc = useQueryClient();
  // A stale answer means the invoice or order moved: every cached answer (for any choice set) is old, so drop them all
  // before reading again; a choice set picked earlier must never show "ready" from a cache.
  const readAgain = React.useCallback(() => {
    qc.removeQueries({ queryKey: ["invoices", invoiceId, "update-from-order"] });
    void refetch();
  }, [qc, invoiceId, refetch]);

  React.useEffect(() => {
    if (open) return;
    setChoices({});
    setLocalError(null);
  }, [open]);
  React.useEffect(() => {
    if (parseUpdateFromOrderError(error)?.code === API_ERROR_CODES.UPDATE_FROM_ORDER_STALE)
      readAgain();
  }, [error, readAgain]);

  const unitAware = [error, localError, previewError].some(isUnitAwareLine);
  const failure = parseUpdateFromOrderError(error ?? localError);
  const notAllowed =
    failure?.code === API_ERROR_CODES.UPDATE_FROM_ORDER_NOT_ALLOWED ? failure.data : null;
  const refusal =
    p?.refusal ??
    (notAllowed
      ? {
          reason: notAllowed.reason as UpdateFromOrderRefusal,
          nextStep: (notAllowed.nextStep ?? null) as UpdateFromOrderNextStep | null,
        }
      : null);
  const message = failure
    ? notAllowed
      ? null
      : updateFromOrderCopy(failure.code, failure.data.reason)
    : localError
      ? genericToastCopy(localError)
      : null;

  const rows = p?.rows ?? [];
  const choosable = rows
    .filter((r) => CHOOSE.has(r.kind) && r.allowed.length > 0)
    .sort((a, b) => Number(b.lowersOrderLine) - Number(a.lowersOrderLine));
  const willAdd = rows.filter((r) => r.kind === "WILL_ADD");
  const fees = rows.filter((r) => r.kind === "KEPT_FEE");
  const lowered = choosable.filter((r) => r.lowersOrderLine);
  // The server's figures must be for THESE choices (a placeholder answer is for the previous ones).
  const ready =
    !!p &&
    p.newInvoiceTotal != null &&
    p.orderTotalAfter != null &&
    choosable.every((r) => choices[r.key] && r.choice === choices[r.key]);
  // lens-1207: "already matches" comes only from the server's own verdict (the preview's `outOfStep`, the rule Send refuses with),
  // never from the local row census: a legacy shape comes back as all MATCH rows while the apply still fixes it (beta A1).
  // TODO(B1659 C1b): read `p.outOfStep` once the preview type carries it; until then a missing field reads as out of step.
  const outOfStep = (p as { outOfStep?: boolean } | undefined)?.outOfStep;
  const nothingToDo = !!p && !refusal && choosable.length === 0 && willAdd.length === 0;
  const matches = nothingToDo && outOfStep === false;
  const nothingToChoose = nothingToDo && !matches;
  const choose = (key: string, c: UpdateFromOrderChoice) => setChoices((s) => ({ ...s, [key]: c }));
  const keepAll = () =>
    setChoices((s) => ({
      ...s,
      ...Object.fromEntries(
        choosable.filter((r) => r.kind === "DIFFERS").map((r) => [r.key, "KEEP_INVOICE"]),
      ),
    }));

  const commit = async () => {
    if (!ready || !p) return;
    const body: UpdateFromOrderApply = {
      choices: Object.fromEntries(choosable.map((r) => [r.key, choices[r.key]])),
      expectedUpdatedAt: p.updatedAt,
      expectedNewTotal: p.newInvoiceTotal!,
      expectedOrderTotal: p.orderTotalAfter!,
    };
    setLocalError(null);
    if (onCommit) return onCommit(body);
    try {
      await apply.mutateAsync(body);
      onUpdated?.();
    } catch (e) {
      setLocalError(e);
      if (parseUpdateFromOrderError(e)?.code === API_ERROR_CODES.UPDATE_FROM_ORDER_STALE)
        readAgain();
    }
  };

  const step = refusal?.nextStep ? NEXT_STEP[refusal.nextStep] : null;
  const footer = (
    <div className="space-y-2">
      {/* Pinned with the buttons, not at the top of a list that may have scrolled away (Modal has no notice prop). */}
      {message && (
        <p role="alert" className="rounded-md bg-amber-50 p-3 text-sm text-navy">
          {message}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" className="h-11" onClick={onClose}>
          {refusal || matches || unitAware ? "Close" : "Cancel"}
        </Button>
        {!refusal && !unitAware && choosable.some((r) => r.kind === "DIFFERS") && (
          <Button variant="secondary" className="h-11" onClick={keepAll}>
            Keep all invoice figures
          </Button>
        )}
        {/* Added items alone, or nothing at all to choose, still get the one confirm: B1659's core case and beta A1. */}
        {!refusal && !unitAware && !!p && !matches && (
          <Button
            className="h-11"
            disabled={!ready || apply.isPending}
            onClick={() => void commit()}
          >
            {props.commitLabel ?? "Update invoice"}
          </Button>
        )}
      </div>
    </div>
  );

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Update from order"
      description={p ? `Invoice ${p.invoiceNumber}, order ${p.orderNumber ?? "none"}` : undefined}
      footer={footer}
    >
      {unitAware ? (
        <div data-testid="ufo-refusal" role="alert" className="space-y-3 text-sm text-navy">
          <p>{UFO_UNIT_AWARE_COPY}</p>
          <Link href={`/invoices/${invoiceId}`} onClick={onClose} className={STEP_LINK}>
            Open the invoice
          </Link>
        </div>
      ) : !p ? (
        <p className="text-sm text-navy/60">Loading the lines…</p>
      ) : refusal ? (
        <div data-testid="ufo-refusal" role="alert" className="space-y-3 text-sm text-navy">
          <p>{UFO_REASON_COPY[refusal.reason] ?? UFO_REASON_COPY.NOT_DRAFT}</p>
          {step && (
            <Link
              href={step[1](invoiceId, p.orderId ?? "")}
              onClick={onClose}
              className={STEP_LINK}
            >
              {step[0]}
            </Link>
          )}
        </div>
      ) : matches ? (
        <p className="text-sm text-navy">This invoice already matches its order.</p>
      ) : (
        <div className="space-y-4 text-sm text-navy">
          {nothingToChoose && (
            <p data-testid="ufo-nothing-to-choose">
              The amounts already match the order. Update the invoice to finish bringing it in step.
            </p>
          )}
          <ul className="space-y-3">
            {choosable.map((r) => (
              <li key={r.key} data-testid={`ufo-line-${r.key}`} className="rounded-md border p-3">
                <p className="font-medium">{r.description}</p>
                <p className="text-xs text-navy/70">
                  Invoice {figs(r.invoice)} · Order {figs(r.order)}
                </p>
                {r.kind === "GROUP" && r.invoice && r.order && (
                  <p className="text-xs">
                    {r.invoiceLines?.length ?? 2} invoice lines become one:{" "}
                    {fmt(r.invoice.subtotal)} to {fmt(r.order.subtotal)}
                  </p>
                )}
                {keepsOrderFigures(r, choices[r.key]) && (
                  <p className="text-xs text-navy/70">The order line keeps its figures.</p>
                )}
                <div
                  role="radiogroup"
                  aria-label={r.description}
                  className="mt-2 flex flex-wrap gap-2"
                >
                  {r.allowed.map((c) => (
                    <label
                      key={c}
                      className="flex min-h-11 items-center gap-2 rounded-md border px-3"
                    >
                      <input
                        type="radio"
                        name={r.key}
                        checked={choices[r.key] === c}
                        onChange={() => choose(r.key, c)}
                      />
                      {CHOICE_LABEL[c]}
                    </label>
                  ))}
                </div>
              </li>
            ))}
          </ul>
          <Lines
            id="ufo-will-add"
            title="Will be added"
            lines={willAdd.map((r) => `${r.description}: ${figs(r.order)}`)}
          />
          <Lines
            id="ufo-untouched"
            title="Left as they are"
            lines={fees.map((r) => `${r.description}: ${fmt(r.invoice?.subtotal ?? 0)}`)}
          />
          <p data-testid="ufo-invoice-total" className="font-medium">
            Invoice total {fmt(p.invoiceTotalNow)}
            {ready
              ? ` to ${fmt(p.newInvoiceTotal!)}`
              : ". Choose for each line to see the new total"}
          </p>
          {ready && lowered.length > 0 && (
            <div data-testid="ufo-order-lowered" className="rounded-md bg-amber-50 p-3">
              <p className="font-medium">
                Order total {fmt(p.orderTotalNow)} to {fmt(p.orderTotalAfter!)}
              </p>
              <Lines
                title="Keeping the invoice figures lowers these order lines:"
                lines={lowered.map((r) => loweredLine(r))}
              />
            </div>
          )}
          {p.previouslySent && (
            <p className="text-navy/70">
              Your customer has an earlier copy. Send this one when you&apos;re ready.
            </p>
          )}
        </div>
      )}
    </Modal>
  );
}
