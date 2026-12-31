"use client";

// ─── B1660 PR-3b: "New credit memo" ────────────────────────────────────────────────────────────────────
//
// Pick the customer, then the products, then Save. Products reuses InlineReturnSection on the memo quote route
// (POST /credit-memos/quote) and saves with POST /credit-memos; "Just an amount" is today's credit note form
// (CreditAmountPane, POST /credit-notes). No money is worked out here: every figure shown is the server's, formatted.
import { invoiceLineLabel } from "@/lib/product-display";
import * as React from "react";
import { Search, X } from "lucide-react";
import { Button, Input, Modal } from "@routeflow/ui/web";
import {
  buildCaptureRequest,
  DEFAULT_RETURN_REASON,
  extractRefusalMessage,
  mintReturnKey,
  restocksForReason,
} from "@routeflow/returns";
import {
  API_ERROR_CODES,
  type InlineReturnRecord,
  type MemoAutoApplyResult,
  type ReturnReason,
} from "@routeflow/types";
import {
  useCreateCreditMemo,
  useCreditMemoQuote,
  type CreditMemoQuote,
} from "@/lib/api/credit-memos";
import { openCreditBalance, useCreditNote } from "@/lib/api/credit-notes";
import { AnchoredList } from "@/components/AnchoredList";
import { useCustomer, useCustomers } from "@/lib/api/customers";
import { useInvoice, useInvoiceSettings, useInvoices } from "@/lib/api/invoices";
import type { useInlineReturnQuote } from "@/lib/api/inline-returns";
import { useDeniedGroups } from "@/lib/api/my-permissions";
import { fmt } from "@/lib/formatting";
import { closeListFirst, keepScreenFillingWindow } from "@/lib/keep-screen-filling-window";
import { useDismissOnLeave } from "@/lib/use-dismiss-on-leave";
import { useListboxNav } from "@/lib/use-listbox-nav";
import {
  InlineReturnSection,
  type InlineReturnSectionState,
} from "../../returns/_components/InlineReturnSection";
import { CreditAmountPane } from "./CreditAmountPane";
import { amountAfterSave, beforeSaveLine, productsAfterSave } from "./memo-auto-apply-copy";
import { isOpenInvoiceStatus } from "@/lib/open-invoice-status";
import { invoiceTakesCredit, offersUseOn } from "./memo-invoice-status";
import { memoPlanGateLine } from "./memo-plan-gate";

/** The memo routes' own refusals, worded as the form's lines (never the server's text, never "returns"): the credit price
 *  typed above what was quoted, and the plan gate (the memo routes' only plan refusal is flag.credit_notes). */
const OVER_CAP_CODE = "RETURN_CREDIT_OVER_CAP";
const RAISE_REFUSED = "You can lower this price, not raise it. To give more, use Just an amount.";
function asMemoRefusal(err: unknown): unknown {
  const res = (err as { response?: { status?: number; data?: { code?: string } } } | undefined)
    ?.response;
  const worded = (code: string | undefined, message: string) => ({
    ...(err as object),
    response: { ...res, status: 400, data: { ...res?.data, code, message } },
  });
  const planLine = memoPlanGateLine(err);
  if (planLine) return worded(undefined, planLine);
  if (res?.data?.code === OVER_CAP_CODE) return worded(OVER_CAP_CODE, RAISE_REFUSED);
  return err;
}

/** Which doors this user may use: Products needs Orders and Finance, "Just an amount" needs Finance. */
export function useCreditMemoModes() {
  const denied = useDeniedGroups();
  const finance = !denied.includes("FINANCE");
  return { products: finance && !denied.includes("ORDERS"), amount: finance };
}

/** The invoice a memo is given against (B1660 PR-3c). `orderId` null/absent = an invoice with no stock behind it. */
export interface MemoInvoice {
  id: string;
  invoiceNumber: string;
  orderId?: string | null;
  /** When known, the same status rule as the list (`invoiceTakesCredit`) applies to the opened invoice too. */
  status?: string;
}

interface MemoCustomer {
  id: string;
  businessName: string;
  contactName?: string;
  openBalance?: number;
}

const NO_PRODUCTS_WORDS = {
  NO_SALES: (name: string) => `${name} has no sales yet, so there are no products to credit.`,
  ORDERLESS_INVOICES: (name: string) =>
    `${name}'s invoices have no stock behind them, so this credit is an amount only.`,
} as const;

const QUOTE_ERROR = "Couldn't work out the credit. Please try again.";

const SECTION_COPY = {
  heading: "Products",
  reasonLabel: "Why?",
  working: "Working out the credit…",
};

export function CreditMemoForm({
  open,
  onClose,
  onSuccess,
  customer,
  invoice,
  initialAmount,
  initialReason,
  idempotencyKey,
  excessBound,
  onExcessRefused,
  expectedInvoiceUpdatedAt,
  onMemoCreated,
  describeCreated,
}: {
  open: boolean;
  onClose: () => void;
  onSuccess: (creditNoteId: string) => void;
  customer?: MemoCustomer;
  /** Opened from an invoice: "For invoice" starts on it. */
  invoice?: MemoInvoice;
  /** W-1722: open on "Just an amount" holding this figure (the server's, untouched) and this reason text; both editable. */
  initialAmount?: number;
  initialReason?: string;
  /** W-1722: one key per opening, sent on the create so a retry or double confirm makes one memo. */
  idempotencyKey?: string;
  /**
   * W-1884: an amount memo for the cash paid beyond `overTotal`: capped at `max` on screen AND sent as `excessOverTotal`, as one
   * prop so neither goes without the other. Applies only while "For invoice" is still the opened invoice; absent = no cap.
   */
  excessBound?: { max: number; overTotal: number };
  /** W-1884: told when the server refuses the amount as more than the uncredited excess (the host re-runs its preview). */
  onExcessRefused?: () => void;
  /** W-1722: the opened invoice's `updatedAt`; sent with the create only while "For invoice" is still that invoice. */
  expectedInvoiceUpdatedAt?: string;
  /** W-1722: told when an amount memo is saved (before the done screen), with its number. */
  onMemoCreated?: (
    creditNoteId: string,
    creditNoteNumber?: string,
    forInvoiceId?: string | null,
  ) => void;
  /** W-1722: a line under the success toast, from the created memo. */
  describeCreated?: (cn: {
    invoiceId?: string | null;
  }) => string | undefined | Promise<string | undefined>;
}) {
  const modes = useCreditMemoModes();
  const [picked, setPicked] = React.useState<MemoCustomer | null>(customer ?? null);
  const [term, setTerm] = React.useState("");
  const [debounced, setDebounced] = React.useState("");
  const [listOpen, setListOpen] = React.useState(false);
  const customerAnchorRef = React.useRef<HTMLDivElement>(null);
  const [mode, setMode] = React.useState<"products" | "amount">("products");
  const [noProducts, setNoProducts] = React.useState<
    keyof typeof NO_PRODUCTS_WORDS | "unknown" | null
  >(null);
  const [sec, setSec] = React.useState<InlineReturnSectionState | null>(null);
  const [shelf, setShelf] = React.useState<Record<string, boolean>>({}); // ticks the clerk set by hand
  const [invoiceId, setInvoiceId] = React.useState(customer && invoice ? invoice.id : ""); // "" = None
  const [again, setAgain] = React.useState<Record<string, string>>({}); // why credit a product again
  // products the server refused as already credited (B961) though the quote did not flag them; null = every product
  const [refused, setRefused] = React.useState<string[] | null | undefined>(undefined);
  const [confirmNew, setConfirmNew] = React.useState(false);
  // R-1613: the amount pane is on its confirm step, so "For invoice" is locked (Back to change it).
  // true while "Just an amount" is showing only because the quote found nothing to credit by product (not a click)
  const autoAmount = React.useRef(false);
  const [paneConfirming, setPaneConfirming] = React.useState(false);
  const [error, setError] = React.useState("");
  const [done, setDone] = React.useState<{
    record: InlineReturnRecord;
    stocked: boolean;
    /** The invoice the clerk gave the credit from, when one was chosen: settle's share is worded against it. */
    settledInvoiceNumber?: string;
  } | null>(null);
  const [seq, setSeq] = React.useState(0);
  const returnKey = React.useRef("");
  const busy = React.useRef(false);
  const reasonRef = React.useRef<ReturnReason>(DEFAULT_RETURN_REASON);
  const basePrice = React.useRef<Record<string, number>>({});

  const memoQuote = useCreditMemoQuote();
  const createMemo = useCreateCreditMemo();
  const { data: customersData } = useCustomers(
    { search: debounced || undefined, limit: 50 },
    { enabled: open },
  );
  const { data: fullCustomer } = useCustomer(picked?.id ?? "");
  const { data: invoiceList } = useInvoices(
    { customerId: picked?.id, limit: 100 },
    { enabled: open && !!picked },
  );
  const { data: invoiceDetail } = useInvoice(invoiceId);
  // R-1615: an amount memo given for an invoice stays on screen until the clerk has read where the credit went.
  const [amountDone, setAmountDone] = React.useState<{
    id: string;
    invoiceId?: string;
    invoiceNumber?: string;
    status?: string;
    /** R-1616: what the save-time pass did; present only when "Automatically apply credits" was on for this save. */
    result?: MemoAutoApplyResult;
  } | null>(null);
  const { data: savedMemo } = useCreditNote(done?.record.creditNoteId ?? amountDone?.id ?? "");
  // R-1616: the tenant's "Automatically apply credits" switch (a read any signed-in user may make); absent = off.
  const { data: invoiceSettings } = useInvoiceSettings();
  const autoApplyOn = !!invoiceSettings?.creditAutoApplyOnSend;
  const offerUseOn = offersUseOn(amountDone?.status);
  // R-1616: the pass's sentence after an amount save; none when the pass did not run or failed (R-1615 words then).
  const amountResult = amountDone?.result && !amountDone.result.failed ? amountDone.result : null;
  const amountCopy =
    amountDone && amountResult
      ? amountAfterSave({
          result: amountResult,
          creditNoteNumber: savedMemo?.creditNoteNumber ?? "The credit",
          customerName: picked?.businessName ?? "",
          origin:
            amountDone.invoiceId && amountDone.invoiceNumber
              ? {
                  id: amountDone.invoiceId,
                  invoiceNumber: amountDone.invoiceNumber,
                  status: amountDone.status,
                }
              : null,
        })
      : null;
  // R-1652: a products memo's words, from the capture's own answer; the memo's amount is the saved memo's.
  const productsResult = done?.record.autoApplyResult;
  const productsCopy =
    done && savedMemo && productsResult?.enabled && !productsResult.failed
      ? productsAfterSave({
          result: productsResult,
          creditNoteNumber: savedMemo.creditNoteNumber ?? "The credit",
          customerName: picked?.businessName ?? "",
          amount: Number(savedMemo.amount),
          settledInvoiceNumber: done.settledInvoiceNumber,
        })
      : null;

  React.useEffect(() => {
    const t = setTimeout(() => setDebounced(term), 300);
    return () => clearTimeout(t);
  }, [term]);

  React.useEffect(() => {
    if (!open) return;
    setPicked(customer ?? null);
    setInvoiceId(customer && invoice ? invoice.id : "");
    setMode(initialAmount != null ? "amount" : "products");
    setNoProducts(null);
    setSec(null);
    setShelf({});
    setAgain({});
    setRefused(undefined);
    setConfirmNew(false);
    setError("");
    setDone(null);
    setAmountDone(null);
    setSeq((n) => n + 1);
    returnKey.current = "";
    busy.current = false;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, customer?.id, invoice?.id]);

  const quote = (sec?.quote ?? null) as CreditMemoQuote | null;
  // The quote says there is nothing to credit by product (no carrying order): land on "Just an amount" and say why.
  React.useEffect(() => {
    if (!quote || quote.carryingOrderId !== null) return; // undefined is a failed quote, never "no products"
    setNoProducts(quote.noProductsReason ?? "unknown");
    autoAmount.current = true;
    setMode("amount");
  }, [quote]);
  // The price each product was quoted at, before any lower price the clerk typed (only a comparison is made on it).
  React.useEffect(() => {
    for (const c of quote?.chunks ?? []) {
      if (c.unitPrice != null) basePrice.current[c.productId] = c.originalPrice ?? c.unitPrice;
    }
  }, [quote]);

  // "For invoice": the opened invoice first (R-1614: always, for as long as it is this customer's form), then the
  // customer's other live invoices, once each.
  const offerOpened =
    !!invoice &&
    !!customer &&
    picked?.id === customer.id &&
    (invoice.status === undefined || invoiceTakesCredit(invoice.status));
  const invoiceOptions: MemoInvoice[] = [
    ...(offerOpened && invoice ? [invoice] : []),
    ...(invoiceList?.data ?? []).filter(
      (i) => i.id !== invoice?.id && invoiceTakesCredit(i.status),
    ),
  ];
  const chosen = invoiceOptions.find((i) => i.id === invoiceId);
  // R-1616: the line under Save. It names no invoice (the server owns the order); "no unpaid invoices" only when the
  // list holds every invoice and none is open.
  const unpaidInvoices = (invoiceList?.data ?? []).filter((i) => isOpenInvoiceStatus(i.status));
  const listComplete =
    !!invoiceList &&
    (invoiceList.meta?.total === undefined || invoiceList.meta.total <= invoiceList.data.length);
  const autoApplyLine = autoApplyOn
    ? beforeSaveLine(
        picked?.businessName ?? "",
        !invoiceList || !listComplete || unpaidInvoices.length > 0,
      )
    : null;
  const sourceOrderId = chosen?.orderId || undefined;
  const orderless = !!chosen && !sourceOrderId; // no order behind it: an amount only
  const eff = orderless || !modes.products ? "amount" : !modes.amount ? "products" : mode;
  const name = picked?.businessName ?? "";
  const lines = sec?.lines ?? [];
  const products = lines.filter(
    (l, i) => lines.findIndex((o) => o.productId === l.productId) === i,
  );
  const quoteMutation = {
    ...memoQuote,
    // the server's restock default follows the reason, so the quote carries it
    mutate: (dto: object, opts?: { onError?: (err: unknown) => void }) =>
      (memoQuote.mutate as (d: object, o?: object) => void)(
        { ...dto, reason: reasonRef.current },
        opts && { ...opts, onError: (err: unknown) => opts.onError?.(asMemoRefusal(err)) },
      ),
  } as unknown as ReturnType<typeof useInlineReturnQuote>;

  const chunksOf = (pid: string) => (quote?.chunks ?? []).filter((c) => c.productId === pid);
  const neverSold = products.filter((l) => chunksOf(l.productId).some((c) => c.neverSold));
  const askAgain = (pid: string) =>
    chunksOf(pid).some((c) => c.leftToCredit === 0) ||
    (refused !== undefined && (refused === null || refused.includes(pid)));
  const mustExplain = (pid: string) => askAgain(pid) && !(again[pid] ?? "").trim();
  const isNeverSold = (pid: string) => chunksOf(pid).some((c) => c.neverSold);
  // R-1594 item 3: no reason picked yet = no box ticked by default (a tick by hand is still kept)
  const reasonChosen = sec?.reasonChosen !== false;
  const ticked = (pid: string, reason: string) =>
    !isNeverSold(pid) &&
    (shelf[pid] ??
      (reasonChosen &&
        chunksOf(pid).every((c) => c.restockDefault !== false) &&
        restocksForReason(
          (reason || sec?.captureReason || DEFAULT_RETURN_REASON) as ReturnReason,
        )));
  const isRaised = (l: (typeof lines)[number]) => {
    const typed = (l.creditUnitPrice ?? "").trim();
    const base = basePrice.current[l.productId];
    return typed !== "" && base !== undefined && Number(typed) > base;
  };
  const raised = lines.some(isRaised);
  // What the invoice's lines may still take, from the quote itself (never worked out here).
  const invLines =
    eff === "products" && sourceOrderId && sec?.quoteStatus === "current"
      ? quote?.invoiceLines
      : undefined;
  const lineName = (itemId: string, invoiceNumber: string) => {
    const it = invoiceDetail?.items?.find((x) => x.id === itemId);
    return it
      ? (invoiceLineLabel(it) ?? `A line on ${invoiceNumber}`)
      : `A line on ${invoiceNumber}`;
  };
  const offInvoice = (pid: string) => !!invLines && !invLines.some((il) => il.productId === pid);
  // R-1593: the quote says the take does not fit; the words are ours, built from `remaining`.
  const headroom = quote?.headroomRefusal ?? null;
  const headroomRow = headroom?.productId && !headroom.orderBound ? headroom.productId : null;
  const headroomWords = headroom
    ? `Only ${fmt(headroom.remaining)} of credit is left on ${headroom.orderBound ? "this sale" : "this line"}.`
    : "";
  const malformed = !!quote && quote.carryingOrderId === undefined;
  const current =
    sec?.quoteStatus === "current" &&
    !!quote &&
    typeof quote.carryingOrderId === "string" &&
    products.length > 0; // the quote on open has no lines: nothing to give yet
  const blocked =
    !current ||
    !reasonChosen ||
    raised ||
    !!headroom ||
    products.some((l) => offInvoice(l.productId) || mustExplain(l.productId)) ||
    createMemo.isPending ||
    confirmNew;

  function send() {
    if (!quote?.carryingOrderId || !picked || !sec || busy.current) return;
    busy.current = true;
    setConfirmNew(false);
    setError("");
    if (!returnKey.current) returnKey.current = mintReturnKey();
    const body = buildCaptureRequest({
      customerId: picked.id,
      orderId: quote.carryingOrderId,
      sourceOrderId,
      lines: lines.map((l) => ({ ...l, alreadyReturnedReason: again[l.productId] ?? "" })),
      returnKey: returnKey.current,
      reason: sec.captureReason,
    });
    const stocked = products.some((l) => ticked(l.productId, l.reason));
    createMemo.mutate(
      {
        ...body,
        resolution: "STORE_CREDIT",
        items: body.items.map((i) => ({
          ...i,
          restock: ticked(
            i.productId,
            lines.find((l) => l.productId === i.productId)?.reason ?? "",
          ),
        })),
      },
      {
        onSuccess: (record) =>
          setDone({ record, stocked, settledInvoiceNumber: chosen?.invoiceNumber }),
        onError: (err) => {
          busy.current = false;
          const data = (err as { response?: { data?: { code?: string; productId?: string } } })
            .response?.data;
          if (data?.code === API_ERROR_CODES.INLINE_RETURN_ALREADY_RETURNED_REASON_REQUIRED) {
            // a definite refusal, nothing written: ask for the reason on that product and retry on a fresh key
            returnKey.current = "";
            setRefused(data.productId ? [...(refused ?? []), data.productId] : null);
          }
          setError(extractRefusalMessage(asMemoRefusal(err)));
        },
      },
    );
  }

  function give() {
    if (neverSold.length > 0 && !confirmNew) setConfirmNew(true);
    else send();
  }

  const openBalance = picked?.openBalance ?? fullCustomer?.openBalance;
  const shown: MemoCustomer[] = (customersData?.data ?? []).slice(0, 8);
  const customerList = listOpen && !!term && !!debounced;
  const pickCustomer = (c: MemoCustomer) => {
    setPicked(c);
    setTerm("");
    setDebounced("");
  };
  const nav = useListboxNav({
    items: shown,
    open: customerList,
    onPick: pickCustomer,
    onClose: () => setListOpen(false),
    resetKey: term,
    idPrefix: "memo-customer",
  });
  const leave = useDismissOnLeave(setListOpen);
  React.useEffect(() => {
    document.getElementById(nav.optionId(nav.highlight))?.scrollIntoView?.({ block: "nearest" });
  }, [nav.highlight]); // eslint-disable-line react-hooks/exhaustive-deps
  const modeButton = (value: "products" | "amount", label: string) => (
    <button
      type="button"
      aria-pressed={eff === value}
      onClick={() => {
        autoAmount.current = false;
        setNoProducts(null);
        setMode(value);
      }}
      className={`h-9 flex-1 rounded-md px-3 text-sm font-medium ${eff === value ? "bg-navy text-white" : "bg-white text-navy"}`}
    >
      {label}
    </button>
  );

  const footer =
    picked && eff === "products" && !done ? (
      <>
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
        <Button disabled={blocked} onClick={give}>
          {current && quote ? `Give ${fmt(quote.total)} credit` : "Give credit"}
        </Button>
      </>
    ) : undefined;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="New credit memo"
      footer={footer}
      onInteractOutside={keepScreenFillingWindow}
      onEscapeKeyDown={closeListFirst}
      className="supports-[height:100dvh]:max-h-[92dvh]"
    >
      {!modes.products && !modes.amount ? (
        <p className="text-sm text-navy">Credit memos need Finance access. Ask your manager.</p>
      ) : amountDone ? (
        <div className="space-y-2 text-sm text-navy" role="status">
          {amountCopy ? (
            amountCopy.lines.map((line) => <p key={line}>{line}</p>)
          ) : (
            /* R-1619: "Use on" only where the apply dialog and the server take the invoice; a paid one just says where it is. */
            <p>
              {`${savedMemo?.creditNoteNumber ?? "The credit"} is on ${name}'s account.${
                offerUseOn ? ` It isn't used on ${amountDone.invoiceNumber} yet.` : ""
              }`}
            </p>
          )}
          <div className="flex justify-end gap-2 pt-2">
            {!amountCopy && offerUseOn && (
              <a
                className="inline-flex items-center text-brand-600 underline"
                href={`/credit-notes/${amountDone.id}?applyTo=${amountDone.invoiceId}`}
              >
                {`Use on ${amountDone.invoiceNumber}`}
              </a>
            )}
            {(amountCopy || !offerUseOn) && (
              <a
                className="inline-flex items-center text-brand-600 underline"
                href={`/credit-notes/${amountDone.id}`}
              >
                View credit memo
              </a>
            )}
            <Button
              onClick={() => {
                onClose();
                onSuccess(amountDone.id);
              }}
            >
              Done
            </Button>
          </div>
        </div>
      ) : done ? (
        <div className="space-y-2 text-sm text-navy" role="status">
          {savedMemo ? (
            <>
              <p>
                {`${savedMemo.creditNoteNumber ? `${savedMemo.creditNoteNumber} · ` : ""}${fmt(Number(savedMemo.amount))} credit given.`}
              </p>
              {productsCopy && productsCopy.length > 0 ? (
                productsCopy.map((line) => <p key={line}>{line}</p>)
              ) : (
                <>
                  {Number(savedMemo.amountUsed) > 0 && (
                    <p>{`${fmt(Number(savedMemo.amountUsed))} came off invoices.`}</p>
                  )}
                  <p>
                    {Number(savedMemo.amountUsed) > 0
                      ? `${fmt(openCreditBalance(savedMemo))} is on ${name}'s account.`
                      : `It's on ${name}'s account.`}
                  </p>
                </>
              )}
            </>
          ) : (
            <p>Credit memo saved.</p>
          )}
          <p>{done.stocked ? "Back in stock." : "Not added to stock."}</p>
          <div className="flex justify-end gap-2 pt-2">
            {done.record.creditNoteId && (
              <a
                className="inline-flex items-center text-brand-600 underline"
                href={`/credit-notes/${done.record.creditNoteId}`}
              >
                View credit memo
              </a>
            )}
            {done.record.creditNoteId && savedMemo && openCreditBalance(savedMemo) > 0 && (
              <a
                className="inline-flex items-center text-brand-600 underline"
                href={`/credit-notes/${done.record.creditNoteId}`}
              >
                Use on an invoice
              </a>
            )}
            <Button onClick={() => onSuccess(done.record.creditNoteId ?? "")}>Done</Button>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {picked ? (
            <div className="flex items-center justify-between rounded-lg border border-brand-300 bg-brand-50 px-3 py-2.5">
              <span>
                <span className="text-sm font-medium text-navy">{picked.businessName}</span>
                {picked.contactName && (
                  <span className="ml-2 text-xs text-navy/70">{picked.contactName}</span>
                )}
              </span>
              {!customer && (
                <button
                  type="button"
                  title="Change customer"
                  className="rounded p-1 text-navy/70 hover:text-danger"
                  onClick={() => {
                    setPicked(null);
                    setInvoiceId("");
                    setSec(null);
                    setMode("products");
                    setNoProducts(null);
                  }}
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
          ) : (
            <div ref={customerAnchorRef} className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-navy/30" />
              <input
                type="search"
                placeholder="Search by business name…"
                value={term}
                onChange={(e) => {
                  setTerm(e.target.value);
                  setListOpen(true);
                }}
                onClick={() => setListOpen(true)}
                onBlur={leave.inputProps.onBlur}
                onKeyDown={(e) => {
                  leave.inputProps.onKeyDown(e); // Tab closes
                  if (e.key === "ArrowDown") setListOpen(true);
                  nav.onKeyDown(e);
                }}
                {...nav.inputProps}
                className="h-10 w-full rounded-lg border border-surface-border bg-white pl-9 pr-3 text-sm text-navy"
              />
              <AnchoredList anchorRef={customerAnchorRef} open={customerList} maxHeight={224}>
                <div {...leave.listProps}>
                  <ul id={nav.listId} role="listbox" aria-label="Customers">
                    {shown.length === 0 && (
                      <li role="status" className="px-3 py-2 text-sm text-navy/70">
                        No customers found.
                      </li>
                    )}
                    {shown.map((c, i) => (
                      <li
                        key={c.id}
                        role="option"
                        id={nav.optionId(i)}
                        aria-selected={i === nav.highlight}
                        className="aria-selected:bg-surface-raised"
                      >
                        <button
                          type="button"
                          tabIndex={-1}
                          className="flex w-full items-center gap-2 px-3 py-2.5 text-left text-sm text-navy hover:bg-surface-raised"
                          onClick={() => pickCustomer(c)}
                        >
                          <span className="font-medium">{c.businessName}</span>
                          {c.contactName && (
                            <span className="text-xs text-navy/70">{c.contactName}</span>
                          )}
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              </AnchoredList>
            </div>
          )}

          {picked && (
            <div className="space-y-4">
              <div>
                <label htmlFor="memo-for-invoice" className="mb-1 block text-sm text-navy">
                  For invoice
                </label>
                <select
                  id="memo-for-invoice"
                  value={invoiceId}
                  disabled={paneConfirming}
                  onChange={(e) => {
                    setInvoiceId(e.target.value);
                    setNoProducts(null);
                    // a pick that undoes a "nothing to credit by product" landing returns to Products on its own
                    if (autoAmount.current) {
                      autoAmount.current = false;
                      setMode("products");
                    }
                  }}
                  className="h-9 w-full rounded-md border border-surface-border bg-white px-2 text-sm text-navy"
                >
                  <option value="">None</option>
                  {invoiceOptions.map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.invoiceNumber}
                    </option>
                  ))}
                </select>
                {eff === "amount" && products.length > 0 && (
                  <p role="status" className="mt-2 text-sm text-navy/80">
                    {orderless
                      ? "Your product lines are kept. To credit them, pick an invoice with stock, or None."
                      : "Your product lines are kept. Switch back to Products to credit them."}
                  </p>
                )}
                {invLines && invLines.length > 0 && (
                  <ul className="mt-2 space-y-0.5 text-sm text-navy">
                    {invLines.map((il) => (
                      <li
                        key={il.invoiceItemId}
                        data-testid={`invoice-line-${il.invoiceItemId}`}
                        className={il.leftToCredit > 0 ? "" : "text-navy/50"}
                      >
                        {lineName(il.invoiceItemId, il.invoiceNumber)}
                        {" · "}
                        {il.leftToCredit > 0 ? `up to ${il.leftToCredit}` : "Already credited"}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div className="flex gap-1 rounded-lg bg-surface-raised p-1">
                {modes.products && modeButton("products", "Products")}
                {modes.amount && modeButton("amount", "Just an amount")}
              </div>
              {!modes.products && modes.amount && (
                <p className="text-sm text-navy/70">
                  Products need Orders access. Ask your manager.
                </p>
              )}
              {orderless && chosen && (
                <p role="status" className="text-sm text-navy/80">
                  {`${chosen.invoiceNumber} has no stock behind it, so this credit is an amount only.`}
                </p>
              )}
              {!orderless && noProducts && noProducts !== "unknown" && eff === "amount" && (
                <p role="status" className="text-sm text-navy/80">
                  {NO_PRODUCTS_WORDS[noProducts](name)}
                </p>
              )}

              {eff === "amount" && (
                <CreditAmountPane
                  invoiceId={invoiceId}
                  invoiceNumber={chosen?.invoiceNumber}
                  onConfirmingChange={setPaneConfirming}
                  customer={{
                    id: picked.id,
                    businessName: name,
                    openBalance: openBalance != null ? Number(openBalance) : undefined,
                  }}
                  onCancel={onClose}
                  autoApplyLine={autoApplyLine}
                  initialAmount={initialAmount}
                  initialReason={initialReason}
                  idempotencyKey={idempotencyKey}
                  excessBound={invoice && invoiceId === invoice.id ? excessBound : undefined}
                  onExcessRefused={onExcessRefused}
                  expectedInvoiceUpdatedAt={
                    invoice && invoiceId === invoice.id ? expectedInvoiceUpdatedAt : undefined
                  }
                  describeCreated={describeCreated}
                  onCreated={(id, result, number, forInvoiceId) => {
                    onMemoCreated?.(id, number, forInvoiceId);
                    // The screen stays up whenever there is something to read: an invoice was chosen (R-1615), or the
                    // save-time pass ran (R-1616), so the clerk sees where the credit went.
                    if (chosen || result?.enabled) {
                      setAmountDone({
                        id,
                        invoiceId: chosen?.id,
                        invoiceNumber: chosen?.invoiceNumber,
                        status: chosen?.status,
                        result: result?.enabled ? result : undefined,
                      });
                      return;
                    }
                    onClose();
                    onSuccess(id);
                  }}
                />
              )}
              {/* R-1614: the section owns the typed lines, so it stays mounted in both modes (hidden in amount). Not for a
                  user without Orders access: the section quotes on open and that route would answer 403. */}
              <div hidden={eff !== "products"} className="space-y-4">
                <>
                  {modes.products && (
                    <InlineReturnSection
                      customerId={picked.id}
                      customerName={name}
                      resetToken={seq}
                      sourceOrderId={sourceOrderId}
                      quoteMutation={quoteMutation}
                      quoteWhenEmpty
                      copy={SECTION_COPY}
                      resultsInFlow
                      reasonRequired
                      isRaise={(pid) => lines.some((l) => l.productId === pid && isRaised(l))}
                      onStateChange={(s) => {
                        reasonRef.current = s.captureReason;
                        setSec(s);
                      }}
                    />
                  )}
                  {eff === "products" &&
                    products.map((l) => (
                      <div key={l.productId} className="space-y-1 text-sm text-navy">
                        <label className="flex items-center gap-2 max-lg:min-h-11">
                          <input
                            type="checkbox"
                            checked={ticked(l.productId, l.reason)}
                            disabled={isNeverSold(l.productId)}
                            onChange={(e) =>
                              setShelf((s) => ({ ...s, [l.productId]: e.target.checked }))
                            }
                          />
                          <span>{`Back on the shelf: ${l.productName}`}</span>
                        </label>
                        {offInvoice(l.productId) && (
                          <p className="text-danger">
                            {`${l.productName} isn't on ${chosen?.invoiceNumber ?? "this invoice"}. Remove it, or set For invoice to None.`}
                          </p>
                        )}
                        {headroomRow === l.productId && (
                          <p role="alert" className="text-danger">
                            {headroomWords}
                          </p>
                        )}
                        {chunksOf(l.productId).some((c) => c.neverSold) && (
                          <p>{`${name} hasn't bought this from you. No tax, not added to stock.`}</p>
                        )}
                        {askAgain(l.productId) && (
                          <>
                            <p className="font-medium">Already credited</p>
                            <Input
                              label={`Why credit ${l.productName} again (required)`}
                              value={again[l.productId] ?? ""}
                              onChange={(e) =>
                                setAgain((a) => ({ ...a, [l.productId]: e.target.value }))
                              }
                            />
                          </>
                        )}
                      </div>
                    ))}
                  {eff === "products" &&
                    headroom &&
                    !products.some((l) => l.productId === headroomRow) && (
                      <p role="alert" className="text-sm text-danger">
                        {headroomWords}
                      </p>
                    )}
                  {eff === "products" && raised && (
                    <p role="alert" className="text-sm text-danger">
                      You can lower this price, not raise it. To give more, use{" "}
                      <button
                        type="button"
                        data-testid="price-raise-switch"
                        className="font-medium underline"
                        onClick={() => {
                          autoAmount.current = false;
                          setMode("amount");
                        }}
                      >
                        Just an amount
                      </button>
                      .
                    </p>
                  )}
                  {eff === "products" && confirmNew && (
                    <div className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3">
                      <p className="text-sm text-navy">
                        {`${name} hasn't bought ${neverSold.map((l) => l.productName).join(", ")} from you. Give ${quote ? fmt(quote.total) : ""} credit anyway?`}
                      </p>
                      <div className="flex justify-end gap-2">
                        <Button variant="secondary" onClick={() => setConfirmNew(false)}>
                          Back
                        </Button>
                        <Button onClick={send}>Yes, give credit</Button>
                      </div>
                    </div>
                  )}
                  {eff === "products" && malformed && (
                    <p role="alert" className="text-sm text-danger">
                      {QUOTE_ERROR}
                    </p>
                  )}
                  {eff === "products" && error && (
                    <p role="alert" className="text-sm text-danger">
                      {error}
                    </p>
                  )}
                </>
              </div>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
