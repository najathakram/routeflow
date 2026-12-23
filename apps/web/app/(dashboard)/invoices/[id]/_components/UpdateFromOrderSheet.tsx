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
  invoicePreviewOf,
  isUnitAwareLine,
  parseUpdateFromOrderError,
  useApplyUpdateFromOrder,
  useOrderEditDryRun,
  useUpdateFromOrderPreview,
  type LineChoices,
  type OrderEditSource,
} from "@/lib/api/update-from-order";
import {
  UFO_REASON_COPY,
  UFO_DRY_CHOICE_MISSING_COPY,
  UFO_DRY_STILL_OUT_OF_STEP_COPY,
  UFO_FEE_ONLY_COPY,
  UFO_NOT_ALLOWED_COPY,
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

/** The sheet's own words for what a dry run says the real save would refuse (never the server's text). */
function wouldRefuseCopy(code: string): string {
  if (code === API_ERROR_CODES.UPDATE_FROM_ORDER_CHOICE_MISSING) return UFO_DRY_CHOICE_MISSING_COPY;
  if (code === API_ERROR_CODES.UPDATE_FROM_ORDER_NOT_ALLOWED) return UFO_NOT_ALLOWED_COPY;
  if (code === API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW) return UFO_DRY_STILL_OUT_OF_STEP_COPY;
  return genericToastCopy({ response: { status: 409, data: { code } } });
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

/** Every row that needs an answer has one (the dry run only speaks about refusals once the clerk has answered). */
function rowsAnswered(p: { rows: UpdateFromOrderRow[] }, choices: LineChoices): boolean {
  return p.rows
    .filter((r) => CHOOSE.has(r.kind) && r.allowed.length > 0)
    .every((r) => choices[r.key]);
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
  /**
   * From a refused order edit (SA amendments 3 and 4): the 409's preview is the first screen and each set of choices is
   * priced by one dry run of the edit, so the totals are the post-edit ones. Without it the sheet reads the invoice's
   * own preview.
   */
  edit?: OrderEditSource;
  /** The combined save is running: the commit button says so and waits. */
  busy?: boolean;
}

export function UpdateFromOrderSheet(props: UpdateFromOrderSheetProps) {
  const { invoiceId, open, onClose, onUpdated, onCommit, error, edit } = props;
  const [choices, setChoices] = React.useState<LineChoices>({});
  const [localError, setLocalError] = React.useState<unknown>(null);
  const standalone = useUpdateFromOrderPreview(invoiceId, choices, open && !edit);
  const dry = useOrderEditDryRun(edit, choices, open);
  const p = edit ? dry.preview : standalone.data;
  const apply = useApplyUpdateFromOrder(invoiceId);
  const qc = useQueryClient();
  // A stale answer means the invoice or order moved: every cached answer (for any choice set) is old, so drop them all
  // before reading again; a choice set picked earlier must never show "ready" from a cache.
  const readAgain = React.useCallback(() => {
    qc.removeQueries({ queryKey: ["invoices", invoiceId, "update-from-order"] });
    void standalone.refetch();
  }, [qc, invoiceId, standalone]);

  React.useEffect(() => {
    if (open) return;
    setChoices({});
    setLocalError(null);
  }, [open]);
  const { adopt } = dry;
  const handled = React.useRef<unknown>(null); // each refusal is read once, whatever re-renders follow
  React.useEffect(() => {
    if (!error || handled.current === error) return;
    handled.current = error;
    if (parseUpdateFromOrderError(error)?.code !== API_ERROR_CODES.UPDATE_FROM_ORDER_STALE) return;
    if (edit)
      adopt(invoicePreviewOf(error)); // the stale confirm's own fresh preview, kept in place
    else readAgain();
  }, [error, edit, adopt, readAgain]);

  const unitAware = [error, localError, dry.error, standalone.error].some(isUnitAwareLine);
  const failure = parseUpdateFromOrderError(error ?? localError ?? dry.error);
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
  const answered = !!p && rowsAnswered(p, choices);
  const message = failure
    ? notAllowed
      ? null
      : updateFromOrderCopy(failure.code, failure.data.reason)
    : localError || dry.error
      ? genericToastCopy(localError ?? dry.error)
      : edit && dry.settled && dry.wouldRefuse && answered
        ? wouldRefuseCopy(dry.wouldRefuse)
        : null;

  const rows = p?.rows ?? [];
  const choosable = rows
    .filter((r) => CHOOSE.has(r.kind) && r.allowed.length > 0)
    .sort((a, b) => Number(b.lowersOrderLine) - Number(a.lowersOrderLine));
  const willAdd = rows.filter((r) => r.kind === "WILL_ADD");
  const fees = rows.filter((r) => r.kind === "KEPT_FEE");
  const lowered = choosable.filter((r) => r.lowersOrderLine);
  // The server's figures must be for THESE choices (a placeholder answer is for the previous ones).
  // A placeholder answer is the previous one, kept while a new one loads: never confirmable (R-1576).
  const ready =
    !!p &&
    !(!edit && standalone.isPlaceholderData) &&
    dry.settled &&
    !dry.wouldRefuse &&
    p.newInvoiceTotal != null &&
    p.orderTotalAfter != null &&
    choosable.every((r) => choices[r.key] && r.choice === choices[r.key]);
  const working = edit && answered && !dry.settled && !dry.error;
  // lens-1207: "already matches" comes only from the server's own verdict (the preview's `outOfStep`, the rule Send refuses with),
  // never from the local row census: a legacy shape comes back as all MATCH rows while the apply still fixes it (beta A1).
  // Only an explicit false counts as in step, so an answer without the field (an older api during a deploy) reads as out of step.
  const nothingToDo = !!p && !refusal && choosable.length === 0 && willAdd.length === 0;
  const matches = nothingToDo && p?.outOfStep === false;
  const nothingToChoose = nothingToDo && !matches;
  // R-1544 note 11: in step on the server's word, but a refused edit sits behind it and only a hand-added fee is left.
  const feeOnly =
    edit &&
    matches &&
    fees.length > 0 &&
    rows.every((r) => r.kind === "MATCH" || r.kind === "KEPT_FEE");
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
      expectedOtherInvoices: p.otherInvoices,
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
        {edit && dry.error && (
          <Button variant="secondary" className="h-11" onClick={dry.retry}>
            Try again
          </Button>
        )}
        {!refusal && !unitAware && choosable.some((r) => r.kind === "DIFFERS") && (
          <Button variant="secondary" className="h-11" onClick={keepAll}>
            Keep all invoice figures
          </Button>
        )}
        {/* Added items alone, or nothing at all to choose, still get the one confirm: B1659's core case and beta A1. */}
        {!refusal && !unitAware && !!p && !matches && (
          <Button
            className="h-11"
            disabled={!ready || apply.isPending || props.busy}
            onClick={() => void commit()}
          >
            {props.busy ? "Saving…" : (props.commitLabel ?? "Update invoice")}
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
      ) : feeOnly ? (
        <p data-testid="ufo-fee-only" className="text-sm text-navy">
          {UFO_FEE_ONLY_COPY}
        </p>
      ) : matches ? (
        <p className="text-sm text-navy">This invoice already matches its order.</p>
      ) : (
        <div className="space-y-4 text-sm text-navy">
          {nothingToChoose && (
            <p data-testid="ufo-nothing-to-choose">
              The amounts already match the order. Update the invoice to finish bringing it in step.
            </p>
          )}
          {edit && (
            <p data-testid="ufo-order-total" className="font-medium">
              Order total with your edit {fmt(p.orderTotalNow)}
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
                    {r.invoiceLines
                      ? `${r.invoiceLines.length} invoice lines`
                      : "These invoice lines"}{" "}
                    become one: {fmt(r.invoice.subtotal)} to {fmt(r.order.subtotal)}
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
              : working
                ? ". Working out the new total…"
                : ". Choose for each line to see the new total"}
          </p>
          {ready && (
            <div
              data-testid="ufo-order-after"
              className={lowered.length > 0 ? "rounded-md bg-amber-50 p-3" : undefined}
            >
              <p className="font-medium">
                Order total {fmt(p.orderTotalNow)} to {fmt(p.orderTotalAfter!)}
              </p>
              <Lines
                id={lowered.length > 0 ? "ufo-order-lowered" : undefined}
                title="Keeping the invoice figures lowers these order lines:"
                lines={lowered.map((r) => loweredLine(r))}
              />
            </div>
          )}
          {ready && !!p.otherInvoices?.length && (
            <div data-testid="ufo-other-invoices">
              <p className="font-medium">
                {p.otherInvoices.some((o) => o.staysAsIs)
                  ? "Other invoices on this order"
                  : "This save also changes"}
              </p>
              {/* The review sheet's own row (IssuedEditReview): what it is, then old total → new total. */}
              <dl className="grid grid-cols-2 gap-2">
                {p.otherInvoices.map((o) => (
                  <React.Fragment key={o.invoiceId}>
                    <dt className="break-words">Invoice {o.invoiceNumber}</dt>
                    <dd>
                      {o.staysAsIs
                        ? `${fmt(o.totalNow)}, stays as it is`
                        : `${fmt(o.totalNow)} → ${fmt(o.newTotal)}`}
                    </dd>
                  </React.Fragment>
                ))}
              </dl>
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
