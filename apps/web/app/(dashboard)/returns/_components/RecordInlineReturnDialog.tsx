"use client";

// ─── Record a return, inline — office web capture (PR 1) ───────────────────────
//
// quote → confirm → result. Customer-scoped quote (no orderId); a carrying order is
// required for capture — pre-set from the entry order when opened from order detail,
// otherwise picked from the customer's own orders. No held/approve/reject UI (PR 2), no
// "different price" excess option or placeholder for it (PR 2b), no mobile mirror (PR 3).
// See local-assets/handoff/2026-09-22/SPEC-inline-returns-capture-web-PR1.md.
//
// #2406 (SA-484): the "lines"+"quote" steps themselves now live in the shared
// `InlineReturnSection` (CreateOrderModal and the order-edit page mount the same component to
// build an `inlineReturn` payload for their own order create/update — see
// OrderInlineReturnsSection). This dialog still owns the order picker, the immediate capture
// call, and the "success"/"refused" screens — `InlineReturnSection` stays mounted underneath
// them (hidden, never unmounted) across a refusal so a retry doesn't lose the operator's typed
// lines/quote.
import { RefundSlipAction } from "./RefundSlipAction";
import { readAutoPrint } from "@/lib/counter-sale";
import { isReadOnlyRefusal } from "@/lib/read-only-refusal";
import { savedReturnAmount } from "@/lib/saved-return-amount";
import * as React from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { useQueryClient } from "@tanstack/react-query";
import { Button, Modal, Select, useToast } from "@routeflow/ui/web";
import { useOrders } from "@/lib/api/orders";
import { useInvoices } from "@/lib/api/invoices";
import { useInvoiceFirstBusiness } from "@/lib/invoice-first-business";
import { returnPickerOptions } from "./return-picker";
import {
  refundReturn,
  storeCreditInstead,
  useCaptureInlineReturn,
  useInlineReturnQuote,
} from "@/lib/api/inline-returns";
import { useOptionalAuth } from "@/lib/auth-context";
import { countNoun } from "@/lib/plural";
import type {
  InlineReturnQuoteResponse,
  InlineReturnRecord,
  InlineReturnRefundEligibility,
  InlineReturnRefundResponse,
  InlineRefundTender,
  InlineReturnResolution,
} from "@routeflow/types";
import {
  buildCaptureRequest,
  canOverrideReturnCredit,
  missingAlreadyReturnedReasons,
  DEFAULT_RETURN_REASON,
  extractRefusalMessage,
  keyReusedReturnOf,
  buildQuoteRequest,
  mintReturnKey,
  refundAmountOf,
} from "@routeflow/returns";
import {
  REFUND_COPY,
  WALK_IN_REFUND_LINE,
  mixedRefundLine,
  noCashLine,
  TENDER_OPTIONS,
  creditOutcomeLine,
  NO_CREDIT_MEMO_SAVED,
  returnCreditLine,
  storeCreditAddedLine,
  handBackLine,
  handOverLine,
  refundedLine,
  refundErrorKind,
  takeBackCreditLabel,
  takeBackRefundLabel,
  tenderFromPaidMethods,
  TERMINAL_REFUND_ERRORS,
  type CreditContext,
  type RefundErrorKind,
} from "./refund-copy";
import { cashAndCredit } from "@/lib/refund-toast";
import { confirmRefusal, walkInStoreCreditRefused } from "./quote-guards";
import { InlineReturnSection, type InlineReturnSectionState } from "./InlineReturnSection";

function money(n: number): string {
  return n.toLocaleString("en-US", { style: "currency", currency: "USD" });
}

export interface RecordInlineReturnDialogProps {
  open: boolean;
  onClose: () => void;
  customerId: string;
  customerName?: string;
  /** W-3140: one line after the customer's name (the invoice door says the form shows the whole sale). */
  note?: string;
  /** W-3140: what already came back of this sale. It scrolls with the form: the header is fixed, and this can be long. */
  past?: string;
  /** The return is saved (before any refund of it): the refreshed lists hold it from here on. */
  onCaptured?: (ret: InlineReturnRecord) => void;
  /** The order this dialog was opened FROM — pre-filters Step 1 to its line items and is
   *  used as the carrying order (capture's `orderId`) with no extra picker. Omit when
   *  opening from customer detail (the order picker below is then required). */
  orderId?: string;
  /** SA-740: the sale the goods are from, sent on every quote and the capture. A counter return passes its sale (REQUIRED
   *  for a walk-in, whose one shared customer row would otherwise match another receipt); omit for a named customer,
   *  whose return may spill across orders. */
  sourceOrderId?: string;
  /** POS-4b: offer "Store credit or Refund" on the quote step (counter receipt + order detail only).
   *  Off (customer detail) = today's dialog, no choice block. */
  allowRefund?: boolean;
  /** Optional: called once when a return is fully recorded — after the refund, if one was chosen
   *  (the counter receipt shows its own hand-back note from `info`). */
  onRecorded?: (result: InlineReturnRecord, info?: RecordedInfo) => void;
  /** W21b: Radix close-focus hook, so the opener can take focus back (no Radix trigger here). */
  onCloseAutoFocus?: (event: Event) => void;
}

/** Refund refusals after a saved capture where the goods are in and nothing was paid out. */
const PENDING_ON_CLOSE: ReadonlySet<RefundErrorKind> = new Set([
  "failed",
  "changed",
  "forbidden",
  "readOnly",
  "needsPaid",
  "notRefundable",
  "paidWithCredit",
  "exceedsCash",
  "dayClosed",
  "saleVoided",
]);
/** Refusals where the saved return can still be given as store credit (not a 403). */
const CREDIT_INSTEAD: ReadonlySet<RefundErrorKind> = new Set([
  "needsPaid",
  "notRefundable",
  "paidWithCredit",
  "dayClosed",
]);

export interface RecordedInfo {
  resolution: InlineReturnResolution;
  tender?: InlineRefundTender;
  amount?: number;
  /** W-3198: this much was given in cash, the rest as store credit. */
  cashPaid?: number;
  /** SA-727b: the return is saved but its refund is still pending (nothing paid out). */
  pending?: boolean;
  /** Pending because the sale's invoice was voided or written off: no refund is coming. */
  saleVoided?: boolean;
  creditLine?: InlineReturnRecord["creditLine"];
}

/** SA-929: what the SERVER recorded for a capture/store-credit answer. A return the server already refunded
 *  (refundMethod EXTERNAL_REFUND with refundedAt) is a refund whatever was chosen; anything else is store credit.
 *  The capture answer carries no tender, so a refund read from it names none. */
function recordedFromServer(ret: InlineReturnRecord, fallbackAmount: number): RecordedInfo {
  const amount = savedReturnAmount(ret) ?? fallbackAmount;
  if (ret.refundMethod === "EXTERNAL_REFUND" && ret.refundedAt) {
    return { resolution: "REFUND", amount };
  }
  return { resolution: "STORE_CREDIT", amount, creditLine: ret.creditLine };
}

type DialogPhase = "capture" | "success" | "refused";

/** The real amount a 409 REFUND_AMOUNT_CHANGED body carries (or the cash left, W-3198); null when absent or unusable. */
function serverAmountOf(err: unknown, field: "amount" | "cashLeft" = "amount"): number | null {
  const amount = (err as { response?: { data?: Record<string, unknown> } } | undefined)?.response
    ?.data?.[field];
  if (amount === 0 && field === "cashLeft") return 0; // no cash left is an answer
  return typeof amount === "number" && Number.isFinite(amount) && amount > 0 ? amount : null;
}

export function RecordInlineReturnDialog({
  open,
  onClose,
  customerId,
  customerName,
  note,
  past,
  onCaptured,
  orderId,
  sourceOrderId,
  allowRefund = false,
  onRecorded,
  onCloseAutoFocus,
}: RecordInlineReturnDialogProps) {
  // W-2663: opened on an order's page (`orderId`), that order's goods are taken first; the quote, the re-quote and the
  // capture all send it. A walk-in's `sourceOrderId` already pins the sale.
  const preferOrderId = sourceOrderId ? undefined : orderId;
  const role = useOptionalAuth()?.user?.role;
  const { toast } = useToast();
  const { data: customerOrders } = useOrders(
    { customerId, limit: 25 },
    { enabled: open && !orderId },
  );
  const invoiceFirst = useInvoiceFirstBusiness({ enabled: open && !orderId });
  const { data: customerInvoices } = useInvoices(
    { customerId, limit: 100 },
    { enabled: open && !orderId },
  );

  const [phase, setPhase] = React.useState<DialogPhase>("capture");
  const [carryingOrderId, setCarryingOrderId] = React.useState(orderId ?? "");
  const [refusalMessage, setRefusalMessage] = React.useState("");
  // #2647: the return already recorded under this capture key (a key-reused 409), else null.
  const [recordedReturn, setRecordedReturn] = React.useState<{
    returnId: string;
    returnNumber: string | null;
  } | null>(null);
  const [result, setResult] = React.useState<InlineReturnRecord | null>(null);
  const [openSeq, setOpenSeq] = React.useState(0);
  // B1465: the fixed footer's two slots (refund error above, action row below), set once the footer mounts
  const [errorHost, setErrorHost] = React.useState<HTMLElement | null>(null);
  const [actionsHost, setActionsHost] = React.useState<HTMLElement | null>(null);
  const [sectionState, setSectionState] = React.useState<InlineReturnSectionState>({
    lines: [],
    quote: null,
    quoteStatus: "none",
    captureReason: DEFAULT_RETURN_REASON,
    problem: null,
  });
  // One UUID per capture ATTEMPT — held in a ref (not state) so a re-render never regenerates
  // it, and reused unchanged across a retry of the SAME attempt (SA-071a #2, corrected
  // 2026-09-22: the capture response carries no `replayed` flag — any 200 is success).
  const returnKeyRef = React.useRef("");

  const qc = useQueryClient();
  // a refund or store credit is its own call, after the save's refresh; also on an error, its answer may be lost
  const rereadReturns = () => void qc.invalidateQueries({ queryKey: ["returns"] });
  const captureMutation = useCaptureInlineReturn();
  const requoteMutation = useInlineReturnQuote();

  // POS-4b: refund-vs-credit state. `saved` = the return the capture recorded (a refund retry
  // never re-captures); `busyRef` absorbs a double click before React re-renders the disabled button.
  const [resolution, setResolution] = React.useState<InlineReturnResolution>("STORE_CREDIT");
  const [tender, setTender] = React.useState<InlineRefundTender | null>(null);
  const [saved, setSaved] = React.useState<InlineReturnRecord | null>(null);
  const [refunding, setRefunding] = React.useState(false);
  const [refundError, setRefundError] = React.useState<RefundErrorKind | null>(null);
  const [refundDone, setRefundDone] = React.useState<{
    tender: InlineRefundTender;
    amount: number;
  } | null>(null);
  // SA-929: the outcome as the server recorded it; the success screen's words come from here, not from the choice.
  const [outcome, setOutcome] = React.useState<RecordedInfo | null>(null);
  const [requoteOverride, setRequoteOverride] = React.useState<InlineReturnQuoteResponse | null>(
    null,
  );
  // The amount the 409 REFUND_AMOUNT_CHANGED body carried: the server's real figure, which the
  // clerk's fresh confirm sends as expectedAmount (no re-quote, so it cannot loop on a re-priced quote).
  const [serverAmount, setServerAmount] = React.useState<number | null>(null);
  // W-3198: the cash left as a refusal said it (somebody else refunded since the quote)
  const [cashLeftNow, setCashLeftNow] = React.useState<number | null>(null);
  const busyRef = React.useRef(false);
  // a refund POST already failed once: a later RETURN_ALREADY_RESOLVED means "check before handing over"
  const retriedRef = React.useRef(false);
  const pendingReportedRef = React.useRef(false);
  const captureSentRef = React.useRef(false);
  const [crediting, setCrediting] = React.useState(false);
  const [requoting, setRequoting] = React.useState(false);

  // Fresh attempt every time the dialog opens — bumps `openSeq`, which InlineReturnSection
  // takes as its own reset signal (clearing lines/quote/reason and re-seeding from the entry
  // order's line items, same as this dialog used to do inline).
  React.useEffect(() => {
    if (!open) return;
    setOpenSeq((n) => n + 1);
    setPhase("capture");
    setCarryingOrderId(orderId ?? "");
    setResult(null);
    setRefusalMessage("");
    setRecordedReturn(null);
    returnKeyRef.current = "";
    setResolution("STORE_CREDIT");
    setTender(null);
    setSaved(null);
    setRefunding(false);
    setRefundError(null);
    setRefundDone(null);
    setOutcome(null);
    setRequoteOverride(null);
    setServerAmount(null);
    setCashLeftNow(null);
    setCrediting(false);
    setRequoting(false);
    retriedRef.current = false;
    pendingReportedRef.current = false;
    captureSentRef.current = false;
    busyRef.current = false;
  }, [open, orderId]);

  const quoted = sectionState.quote as
    (InlineReturnQuoteResponse & Partial<InlineReturnRefundEligibility>) | null;
  // F4: a sale paid with store credit goes back as store credit: show the refund as unavailable, not hidden.
  const paidWithCredit =
    allowRefund && !quoted?.canRefund && !!quoted?.paidWithStoreCredit && !quoted?.customerIsWalkIn;
  const showChoice = allowRefund && (!!quoted?.canRefund || paidWithCredit);
  const walkIn = showChoice && !!quoted?.canRefund && !!quoted?.customerIsWalkIn;
  const effResolution: InlineReturnResolution =
    !showChoice || paidWithCredit ? "STORE_CREDIT" : walkIn ? "REFUND" : resolution;
  // SA-959: a walk-in return is never a credit note (the shared walk-in row cannot hold one). A walk-in that cannot be
  // refunded here (not fully paid, a role, a host with no refund) is told so and offered no take-back.
  const walkInNoRefund = !!quoted?.customerIsWalkIn && !walkIn;
  // Which order the credit lands on decides how far the note can go: only the settled counter sale is "the next order".
  const creditContext: CreditContext = sourceOrderId ? "nextOrder" : "account";
  // W-3198: less cash is left than the refund (else null): Cash gives that and the rest is store credit, which a walk-in can't have
  const cashLeft = cashLeftNow ?? quoted?.cashLeft ?? null;
  const quotedAmount = quoted?.total ?? 0;
  const shownAmount = serverAmount ?? quotedAmount;
  const noCash =
    cashLeft !== null && (cashLeft <= 0 || walkIn)
      ? noCashLine(cashLeft, money(shownAmount))
      : undefined;
  const effTender: InlineRefundTender =
    (noCash && tender === "CASH" ? null : tender) ??
    tenderFromPaidMethods(quoted?.paidMethods, !!noCash);
  const split =
    cashLeft !== null && effTender === "CASH" ? cashAndCredit(cashLeft, shownAmount) : undefined;
  // A 409 that carried the server's figure: the quote's Total follows it, so the screen never shows two amounts. Keyed on the
  // figure alone (the latest quote rides in a ref) so handing it down cannot feed back into its own quote state.
  const quotedRef = React.useRef(quoted);
  quotedRef.current = quoted;
  const serverQuote = React.useMemo(
    () =>
      serverAmount !== null && quotedRef.current
        ? { ...quotedRef.current, total: serverAmount }
        : null,
    [serverAmount],
  );

  /** The server's figure once a capture is saved; the quote only before (or after a re-quote). */
  function savedAmountOf(ret: InlineReturnRecord): number {
    if (serverAmount !== null) return serverAmount;
    if (requoteOverride) return quotedAmount;
    return refundAmountOf(ret.refundAmount) ?? quotedAmount;
  }

  function classify(err: unknown): RefundErrorKind {
    const kind = refundErrorKind(err);
    return kind === "resolved" && retriedRef.current ? "resolvedAfterRetry" : kind;
  }

  function doRetry(ret: InlineReturnRecord) {
    if (busyRef.current) return;
    busyRef.current = true;
    retriedRef.current = true;
    doRefund(ret);
  }

  // SA-727b: a saved REFUND-intent return whose refund is pending is credited instead (never re-captured).
  function doStoreCredit(ret: InlineReturnRecord, cash?: number) {
    if (walkInStoreCreditRefused(quoted)) return; // SA-972 §2.2: a walk-in cannot hold store credit, whatever canRefund says
    if (busyRef.current) return;
    busyRef.current = true;
    retriedRef.current = true;
    setCrediting(true);
    setRefundError(null);
    storeCreditInstead(ret.id, cash).then(
      (rec) => {
        rereadReturns();
        busyRef.current = false;
        setCrediting(false);
        pendingReportedRef.current = true;
        const info = recordedFromServer(rec, savedAmountOf(ret));
        // a repeat after a lost answer says what was saved then, cash included
        if (cash || rec.cashPaid)
          Object.assign(info, { resolution: "REFUND", cashPaid: rec.cashPaid ?? 0 });
        setResult(rec);
        setOutcome(info);
        setPhase("success");
        onRecorded?.(rec, info);
      },
      (err: unknown) => {
        rereadReturns();
        busyRef.current = false;
        setCrediting(false);
        setCashLeftNow((was) => serverAmountOf(err, "cashLeft") ?? was);
        setRefundError(classify(err));
      },
    );
  }

  /** Closing with a saved return whose refund never went through reports it as pending, once. */
  function handleClose() {
    // Goods received, nothing paid out: everything except "already resolved another way".
    const unresolved = !refundError || PENDING_ON_CLOSE.has(refundError);
    if (saved && !refundDone && phase === "capture" && unresolved && !pendingReportedRef.current) {
      pendingReportedRef.current = true;
      onRecorded?.(saved, {
        resolution: "REFUND",
        tender: effTender,
        amount: savedAmountOf(saved),
        pending: true,
        ...(refundError === "saleVoided" && { saleVoided: true }),
      });
    }
    onClose();
  }

  function doRefund(ret: InlineReturnRecord) {
    busyRef.current = !split; // a split is one press of doStoreCredit, which takes it itself
    if (split) return doStoreCredit(ret, cashLeft!);
    setRefunding(true);
    setRefundError(null);
    const amount = savedAmountOf(ret);
    const used = effTender;
    refundReturn(ret.id, { tender: used, expectedAmount: amount }).then(
      (answer) => {
        rereadReturns();
        busyRef.current = false;
        setRefunding(false);
        pendingReportedRef.current = true;
        // SA-929: the words come from what the server recorded (its amount and tender), not from what was sent.
        const recorded = answer as Partial<InlineReturnRefundResponse> | null | undefined;
        const finalTender = recorded?.refundTender ?? used;
        const finalAmount = refundAmountOf(recorded?.refundAmount) ?? amount;
        const info: RecordedInfo = {
          resolution: "REFUND",
          tender: finalTender,
          amount: finalAmount,
        };
        setRefundDone({ tender: finalTender, amount: finalAmount });
        setOutcome(info);
        setResult(ret);
        setPhase("success");
        onRecorded?.(ret, info);
      },
      (err: unknown) => {
        rereadReturns();
        busyRef.current = false;
        setRefunding(false);
        const kind = classify(err);
        setRefundError(kind);
        setCashLeftNow((was) => serverAmountOf(err, "cashLeft") ?? was);
        const changedAmount = kind === "changed" ? serverAmountOf(err) : null;
        if (changedAmount !== null) {
          // The server's own figure came back: show it; the clerk's confirm re-POSTs with it.
          setServerAmount(changedAmount);
        } else if (kind === "changed") {
          // The amount moved under us: re-fetch the quote; the clerk must confirm the new figure.
          // A stale server amount from an earlier 409 must not outrank the re-quote.
          setServerAmount(null);
          setRequoting(true);
          requoteMutation.mutate(
            {
              ...buildQuoteRequest(customerId, sectionState.lines, undefined, sourceOrderId),
              preferOrderId,
            },
            {
              onSuccess: (fresh) => {
                setRequoting(false);
                setRequoteOverride(fresh);
              },
              // A failed re-quote never lets the clerk confirm the old amount: the refund stays pending.
              onError: () => setRefundError("failed"),
            },
          );
        }
      },
    );
  }

  function handleConfirm() {
    const refusal = confirmRefusal({ walkInNoRefund, hasReason: !!sectionState.captureReason });
    if (refusal) {
      toast({ title: refusal, variant: "error" });
      return;
    }
    if (!sectionState.captureReason) return; // narrows the type; confirmRefusal has already said why
    if (showChoice) {
      if (busyRef.current) return;
      busyRef.current = true;
      // Capture already recorded (a refund that needs a fresh confirm): re-POST ONLY the refund.
      if (saved) return doRefund(saved);
    }
    if (!returnKeyRef.current) returnKeyRef.current = mintReturnKey();
    // SA-727: the replay fingerprint includes `resolution`, so once a capture is sent with this key the choice locks
    // and a retry resends the identical body.
    captureSentRef.current = true;
    captureMutation.mutate(
      {
        ...buildCaptureRequest({
          customerId,
          orderId: carryingOrderId,
          lines: sectionState.lines,
          returnKey: returnKeyRef.current,
          reason: sectionState.captureReason,
          sourceOrderId,
        }),
        ...(preferOrderId ? { preferOrderId } : {}),
        ...(showChoice ? { resolution: effResolution } : {}),
      },
      {
        onSuccess: (data) => {
          onCaptured?.(data);
          if (showChoice && effResolution === "REFUND") {
            setSaved(data);
            doRefund(data);
            return;
          }
          busyRef.current = false;
          const info = recordedFromServer(data, quotedAmount);
          setResult(data);
          setOutcome(info);
          setPhase("success");
          onRecorded?.(data, info);
        },
        onError: (err) => {
          busyRef.current = false;
          // A refused REFUND capture (service 403 REFUND_NOT_ALLOWED, or a plain guard 403) gets the fixed
          // refund-permission copy; the shared mapper would show "returns not enabled" or the server text.
          const refundDenied =
            showChoice &&
            effResolution === "REFUND" &&
            !isReadOnlyRefusal(err) &&
            (err as { response?: { status?: number } } | undefined)?.response?.status === 403;
          setRefusalMessage(refundDenied ? REFUND_COPY.forbidden : extractRefusalMessage(err));
          // #2647: the earlier capture WAS recorded: link it and clear the draft (a fresh key and a
          // re-seeded section), so the same goods are not re-entered and credited twice.
          const recorded = keyReusedReturnOf(err);
          setRecordedReturn(recorded);
          if (recorded) {
            returnKeyRef.current = "";
            captureSentRef.current = false;
            setOpenSeq((n) => n + 1);
          }
          setPhase("refused");
        },
      },
    );
  }

  return (
    <Modal
      open={open}
      onClose={handleClose}
      // B1465: the confirm button and the refund error live in a footer outside the scroll body, so both stay in view at 1024x768
      footer={
        phase === "capture" ? (
          <div className="flex w-full flex-col gap-2">
            <div ref={setErrorHost} className="empty:hidden" />
            <div ref={setActionsHost} />
          </div>
        ) : undefined
      }
      onCloseAutoFocus={onCloseAutoFocus}
      title="Record a return"
      description={customerName ? `For ${customerName}${note ? `. ${note}` : ""}` : note}
      className="max-w-2xl"
      closeClassName="max-lg:min-h-11 max-lg:min-w-11 max-lg:inline-flex max-lg:items-center max-lg:justify-center"
    >
      {/* The order picker is dialog-owned state (carryingOrderId) — safe to unmount/remount
       *  for real; InlineReturnSection below is NOT: it keeps running (hidden) across a
       *  refusal/success screen so "Back" resumes with the SAME lines/quote already typed
       *  or fetched (see the file-header note) — passing `hidden` instead of unmounting. */}
      {phase === "capture" && !orderId && (
        <div className="mb-4">
          <Select
            className="max-lg:h-11"
            label={invoiceFirst ? "Which invoice?" : "Which order should this credit apply to?"}
            value={carryingOrderId}
            onChange={(e) => setCarryingOrderId(e.target.value)}
            options={[
              { value: "", label: invoiceFirst ? "Select an invoice…" : "Select an order…" },
              ...returnPickerOptions(
                customerOrders?.data ?? [],
                customerInvoices?.data,
                !!invoiceFirst,
              ),
            ]}
          />
        </div>
      )}
      {phase === "capture" && past && <p className="mb-4 text-sm text-navy/70">{past}</p>}
      <InlineReturnSection
        hidden={phase !== "capture"}
        actionsHost={phase === "capture" ? actionsHost : undefined}
        customerId={customerId}
        entryOrderId={orderId}
        sourceOrderId={sourceOrderId}
        preferOrderId={preferOrderId}
        resetToken={openSeq}
        getQuoteEnabled={!!carryingOrderId}
        waitingFor={`Choose which ${invoiceFirst ? "invoice" : "order"} this credit applies to.`}
        onStateChange={setSectionState}
        quoteOverride={serverQuote ?? requoteOverride}
        totalOnly={!!serverQuote}
        locked={!!saved}
        refusal={walkInNoRefund ? REFUND_COPY.walkInNoRefund : undefined}
        // The money sentence: under the Total only when there is no choice block (a walk-in's one sentence, or no refund
        // offered); with the Store credit / Refund choice it sits with the radio and follows it (mm-ux 93.8%).
        quoteNote={
          walkInNoRefund
            ? null
            : walkIn
              ? REFUND_COPY.walkIn
              : showChoice
                ? null
                : creditOutcomeLine(money(shownAmount), creditContext, customerName)
        }
        renderQuoteFooter={() =>
          showChoice ? (
            <RefundChoice
              amount={money(shownAmount)}
              note={
                effResolution === "REFUND"
                  ? null // the hand-back line under Refund by already says it
                  : creditOutcomeLine(money(shownAmount), creditContext, customerName)
              }
              returnHref={saved ? `/returns/${saved.id}` : undefined}
              walkIn={walkIn}
              refundUnavailable={paidWithCredit}
              resolution={effResolution}
              onResolution={setResolution}
              tender={effTender}
              onTender={setTender}
              locked={
                !!saved ||
                refunding ||
                crediting ||
                captureMutation.isPending ||
                captureSentRef.current
              }
              // SA-749r2 #9: after "more cash than was taken" the tender is the way out, so it stays editable
              tenderEditable={refundError === "exceedsCash"}
              split={split}
              noCash={noCash}
              error={refundError}
              errorHost={errorHost}
            />
          ) : null
        }
        renderActions={() => (
          <Button className="max-lg:min-h-11" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
        )}
        renderQuoteActions={() =>
          walkInNoRefund ? null : showChoice &&
            (refundError === "failed" ||
              refundError === "exceedsCash" ||
              (refundError && TERMINAL_REFUND_ERRORS.has(refundError))) ? (
            saved &&
            (refundError === "failed" ||
              refundError === "exceedsCash" ||
              (CREDIT_INSTEAD.has(refundError) &&
                // a walk-in can't hold store credit: a closed day leaves only the later date
                !(refundError === "dayClosed" && walkIn))) ? (
              <>
                {/* SA-959: a walk-in cannot hold store credit, so it is never offered here */}
                {!walkIn && (
                  <Button
                    className="max-lg:min-h-11"
                    variant="secondary"
                    disabled={refunding}
                    loading={crediting}
                    onClick={() => saved && doStoreCredit(saved)}
                  >
                    Give store credit instead
                  </Button>
                )}
                {refundError === "failed" || refundError === "exceedsCash" ? (
                  <Button
                    className="max-lg:min-h-11"
                    loading={refunding}
                    disabled={crediting}
                    onClick={() => saved && doRetry(saved)}
                  >
                    Retry refund
                  </Button>
                ) : (
                  <Button className="max-lg:min-h-11" onClick={handleClose}>
                    Close
                  </Button>
                )}
              </>
            ) : (
              <Button className="max-lg:min-h-11" onClick={handleClose}>
                Close
              </Button>
            )
          ) : (
            <>
              <Button
                className="max-lg:min-h-11"
                disabled={
                  refunding ||
                  requoting ||
                  requoteMutation.isPending ||
                  // B961: staff must give a reason for every "already returned or credited" product (the server refuses otherwise)
                  (!!sectionState.quote &&
                    canOverrideReturnCredit(role) &&
                    missingAlreadyReturnedReasons(sectionState.lines, sectionState.quote).length >
                      0)
                }
                loading={captureMutation.isPending}
                onClick={handleConfirm}
              >
                {refunding
                  ? "Refunding…"
                  : showChoice && effResolution === "REFUND"
                    ? takeBackRefundLabel(money(shownAmount))
                    : takeBackCreditLabel(money(shownAmount))}
              </Button>
            </>
          )
        }
      />

      {phase === "success" && result && (
        <div className="space-y-3">
          <p className="text-sm font-medium text-navy">Return recorded</p>
          <dl className="space-y-1 text-sm text-navy">
            {result.returnNumber && (
              <div className="flex justify-between">
                <dt className="text-navy/70">Return</dt>
                <dd>
                  <a
                    className="inline-flex items-center text-brand-600 underline max-lg:min-h-11"
                    href={`/returns/${result.id}`}
                  >
                    #{result.returnNumber}
                  </a>
                </dd>
              </div>
            )}
            {result.creditNoteId && (
              <div className="flex justify-between">
                <dt className="text-navy/70">Store credit</dt>
                <dd>
                  <a
                    className="inline-flex items-center text-brand-600 underline max-lg:min-h-11"
                    href={`/credit-notes/${result.creditNoteId}`}
                  >
                    View store credit
                  </a>
                </dd>
              </div>
            )}
            {!refundDone && refundAmountOf(result.refundAmount) !== null && (
              <div className="flex justify-between">
                <dt className="text-navy/70">Amount</dt>
                <dd>{money(refundAmountOf(result.refundAmount) as number)}</dd>
              </div>
            )}
            <div className="flex justify-between">
              <dt className="text-navy/70">Order</dt>
              <dd>
                <a
                  className="inline-flex items-center text-brand-600 underline max-lg:min-h-11"
                  href={`/orders/${result.orderId}`}
                >
                  View order
                </a>
              </dd>
            </div>
          </dl>
          {refundDone ? (
            <p role="status" className="text-sm text-navy">
              {refundedLine(refundDone.tender, money(refundDone.amount))}{" "}
              {handOverLine(refundDone.tender)}
            </p>
          ) : outcome ? (
            <p role="status" className="text-sm text-navy">
              {outcome.cashPaid != null
                ? mixedRefundLine(outcome.cashPaid, outcome.amount ?? 0)
                : outcome.resolution === "REFUND"
                  ? refundedLine(outcome.tender, money(outcome.amount ?? 0))
                  : result.creditNoteId
                    ? returnCreditLine(money(outcome.amount ?? 0), result.creditLine)
                    : outcome.amount === 0
                      ? NO_CREDIT_MEMO_SAVED
                      : storeCreditAddedLine(money(outcome.amount ?? 0))}
            </p>
          ) : null}
          {(refundDone || result.creditNoteId) && (
            <RefundSlipAction returnId={result.id} autoPrint={readAutoPrint()} />
          )}
          {result.parkedReversals && (
            <div
              data-testid="inline-return-parked-warning"
              className="rounded-lg border border-amber-300 bg-amber-50 p-3"
            >
              <p className="text-sm font-medium text-navy">Ledger reversal parked</p>
              <p className="text-xs text-navy/70">
                The store credit and refund are recorded, but{" "}
                {countNoun(result.parkedReversals.pieces, "piece")} across{" "}
                {countNoun(result.parkedReversals.count, "line")}{" "}
                {result.parkedReversals.pieces === 1 ? "was" : "were"} not taken off the regulated
                sales ledger. The original sale&apos;s pack size is unknown, so the system could not
                work out the reversal safely. The period cannot be filed until this is resolved.
                Next step: open the regulated report, supply the pack size for the parked{" "}
                {result.parkedReversals.count === 1 ? "line" : "lines"}, and resolve{" "}
                {result.parkedReversals.count === 1 ? "it" : "them"}.
              </p>
            </div>
          )}
          <div className="flex justify-end">
            <Button className="max-lg:min-h-11" onClick={onClose}>
              Done
            </Button>
          </div>
        </div>
      )}

      {phase === "refused" && (
        <div className="space-y-3">
          <p className="text-sm font-medium text-danger">{refusalMessage}</p>
          {recordedReturn && (
            <Link
              data-testid="inline-return-recorded-link"
              href={`/returns/${recordedReturn.returnId}`}
              className="inline-flex items-center text-sm font-medium text-plum underline max-lg:min-h-11"
            >
              Open {recordedReturn.returnNumber ?? "the recorded return"}
            </Link>
          )}
          <div className="flex justify-end gap-2">
            <Button
              className="max-lg:min-h-11"
              variant="secondary"
              onClick={() => setPhase("capture")}
            >
              Back
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}

function RefundChoice({
  amount,
  note,
  returnHref,
  walkIn,
  refundUnavailable = false,
  resolution,
  onResolution,
  tender,
  onTender,
  locked,
  tenderEditable = false,
  split,
  noCash,
  error,
  errorHost,
}: {
  amount: string;
  /** What this choice does with the money (store credit: where it lands; refund: that it goes back). */
  note: string | null;
  /** The saved return's page: where a refund refused for a closed day is recorded on a later date. */
  returnHref?: string;
  walkIn: boolean;
  refundUnavailable?: boolean;
  resolution: InlineReturnResolution;
  onResolution: (r: InlineReturnResolution) => void;
  tender: InlineRefundTender;
  onTender: (t: InlineRefundTender) => void;
  locked: boolean;
  /** SA-749r2 #9: keep the "Refund by" tender editable although the choice is locked (the way out of a cash cap refusal). */
  tenderEditable?: boolean;
  /** W-3198: what the next cash press gives when less cash is left than the refund. */
  split?: string;
  /** W-3198: why Cash isn't offered (set = it isn't). */
  noCash?: string;
  error: RefundErrorKind | null;
  /** B1465: the dialog's fixed footer, where the error is drawn (null = not mounted yet; undefined = in place). */
  errorHost?: HTMLElement | null;
}) {
  const refund = resolution === "REFUND";
  const errorText = error ? (walkIn ? WALK_IN_REFUND_LINE : REFUND_COPY)[error] : "";
  // "Return recorded." is good news (the return exists), so only what went wrong is red.
  const SAVED = "Return recorded.";
  const startsSaved = errorText.startsWith(SAVED);
  const errorLine = error ? (
    <p role="alert" className="text-sm font-medium">
      {startsSaved && <span className="text-navy">{SAVED} </span>}
      <span className="text-danger">
        {startsSaved ? errorText.slice(SAVED.length).trim() : errorText}
        {error === "exceedsCash" && split && ` ${split}.`}
      </span>
      {(error === "dayClosed" || error === "saleVoided") && returnHref && (
        <>
          {" "}
          <Link href={returnHref} className="font-medium text-brand-600 underline">
            Open the return
          </Link>
        </>
      )}
    </p>
  ) : null;
  const errorSlot =
    errorHost === undefined ? errorLine : errorHost ? createPortal(errorLine, errorHost) : null;
  const tenderSelect = (
    <>
      <Select
        label="Refund by"
        value={tender}
        disabled={locked && !tenderEditable}
        onChange={(e) => onTender(e.target.value as InlineRefundTender)}
        options={TENDER_OPTIONS.filter((o) => !(noCash && o.value === "CASH"))}
      />
      {noCash && <p className="text-sm text-navy">{noCash}</p>}
    </>
  );
  // A walk-in has one way out, so there is no choice to make: the quote note already says why (one sentence), and
  // this is only how to pay it back. No one-option radio, no hand-back line saying it a third time.
  if (walkIn) {
    return (
      <div className="mt-4 space-y-2">
        {tenderSelect}
        {errorSlot}
      </div>
    );
  }
  // The legend sits inside a borderless fieldset in its own bordered box: a legend on the fieldset's own border
  // notches it, which reads as a browser default rather than the brand.
  return (
    <div className="mt-4 rounded-lg border border-surface-border p-3">
      <fieldset className="m-0 min-w-0 space-y-2 border-0 p-0">
        <legend className="mb-2 p-0 text-sm font-medium text-navy">{REFUND_COPY.heading}</legend>
        <label className="flex items-center gap-2 text-sm text-navy max-lg:min-h-11">
          <input
            type="radio"
            name="return-resolution"
            className="h-4 w-4 accent-brand-600"
            checked={!refund}
            disabled={locked}
            onChange={() => onResolution("STORE_CREDIT")}
          />
          Store credit
        </label>
        <label className="flex items-center gap-2 text-sm text-navy max-lg:min-h-11">
          <input
            type="radio"
            name="return-resolution"
            className="h-4 w-4 accent-brand-600"
            checked={refund}
            disabled={locked || refundUnavailable}
            onChange={() => onResolution("REFUND")}
          />
          Refund {amount}
        </label>
        {note && <p className="text-xs text-navy/70">{note}</p>}
        {refundUnavailable && <p className="text-xs text-navy/70">{REFUND_COPY.paidWithCredit}</p>}
        {refund && (
          <>
            {tenderSelect}
            <p role="status" className="text-sm text-navy">
              {split ?? handBackLine(tender, amount)}
            </p>
          </>
        )}
        {errorSlot}
      </fieldset>
    </div>
  );
}
