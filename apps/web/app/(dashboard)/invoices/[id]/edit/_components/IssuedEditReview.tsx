"use client";

import { useQueryClient } from "@tanstack/react-query";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import {
  API_ERROR_CODES,
  type InvoiceEditPreview,
  type InvoiceStatus,
  type PaidCutChoice,
  type ShippedLineAnswerValue,
} from "@routeflow/types";
import { Button } from "@routeflow/ui/web";
import { PaidCutQuestion } from "@/components/PaidCutQuestion";
import { paidCutOf, type PaidCutAsk } from "@/lib/paid-cut";
import { INVOICE_STALE_COPY } from "@/lib/invoice-stale";
import { STAFF_ACCESS_COPY, useStaffAccess } from "@/lib/staff-access";
import { reviewRefusal } from "@/lib/invoice-edit-refusal-copy";
import { formatMoney } from "@/lib/format";
import type { MemoInvoice } from "../../../../credit-notes/_components/CreditMemoForm";
import { CreditMemoForDifference, type MemoHold } from "./CreditMemoForDifference";
import type { LineChange } from "./line-changes";
import { DOOR_LINK, RefusalNotice } from "./RefusalNotice";
import { piecesBack, useAnsweredPreview, type ReviewBody } from "./useAnsweredPreview";
import { soldAs as soldAsOf, soldQty, stockCount, type SoldLine } from "./nothing-surprising";

/** The page's open review: what Save sends, and the server's check of it. */
export interface OpenReview {
  dto: any;
  preview: InvoiceEditPreview;
  /** W-3353: the question the last Save came back with. */
  asked?: PaidCutAsk;
}

/**
 * IF-2.13: the "What changes" step of an issued edit. Every figure is the server's `/edit-preview` answer, shown as
 * given; this file does no money arithmetic (issued-edit-no-client-money.test.ts pins that).
 */
const fmt = (n: number | null) => (n == null ? "-" : formatMoney(n));
const STATUS: Record<InvoiceStatus, string> = {
  DRAFT: "Draft",
  SENT: "Issued",
  VIEWED: "Viewed",
  OVERDUE: "Overdue",
  PARTIAL: "Part paid",
  PAID: "Paid",
  VOID: "Void",
  WRITTEN_OFF: "Written off",
};
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const monthOf = (periodKey: string | null) => {
  const m = /^(\d{4})-(\d{2})$/.exec(periodKey ?? "");
  return m ? `${MONTHS[Number(m[2]) - 1]} ${m[1]}` : "That month";
};

/** W-2582: the two answers, the preset first (the values are the DTO's enum). */
const ANSWERS: Array<{ value: ShippedLineAnswerValue; label: string }> = [
  { value: "CAME_BACK", label: "Back on the shelf" },
  { value: "KEPT", label: "Not back on the shelf" },
];
/** "2 boxes + 3 pcs go back on the shelf"; a bare count is pieces. "1 box goes", "1 box + 3 pcs go". */
const shelfWords = (qty: number | string) => {
  const words = typeof qty === "string" ? qty : qty === 1 ? "1 piece" : `${qty} pieces`;
  return `${words} ${/^1 [^+]*$/.test(words) ? "goes" : "go"} back on the shelf`;
};
/** The codes that mean "ask again", not "refused". */
const ASK_AGAIN = new Set<string>([
  API_ERROR_CODES.INVOICE_STALE,
  API_ERROR_CODES.LOCK_UNAVAILABLE,
  "INVOICE_BUSY",
]);
/** W-3773: refused on the invoice, saved on the order. */
const TAKEN_ON_ORDER = new Set<string>(["ZERO_TOTAL", API_ERROR_CODES.ORDER_EDIT_EMPTIES_INVOICE]);

/**
 * W-1884: the money sentence over a credit-note route with something left to credit. Every figure is the server's (`paid`,
 * `totalAfter`, `creditedBefore`, `excess`) or a stored amount (`nonCashPaid`: applied credit and advance); nothing is worked
 * out here. `excess` is net of earlier credit memos and of non-cash paid, so each is named and the figures sum:
 * paid - applied credit/advance - earlier memos - new total = what can be credited. With neither, the short form already sums.
 */
function sumsSentence(preview: InvoiceEditPreview, nonCashPaid: number): string {
  const paid = formatMoney(preview.paid);
  const total = formatMoney(preview.totalAfter);
  if (!(preview.creditedBefore > 0) && !(nonCashPaid > 0))
    return `Paid ${paid}. The new total ${total} is ${formatMoney(preview.excess)} less than that. Add a credit memo for the difference instead.`;
  const parts = [`Paid ${paid}.`, `New total ${total}.`];
  if (nonCashPaid > 0) parts.push(`Applied credit or advance ${formatMoney(nonCashPaid)}.`);
  if (preview.creditedBefore > 0)
    parts.push(`Earlier credit memos ${formatMoney(preview.creditedBefore)}.`);
  parts.push(`You can credit up to ${formatMoney(preview.excess)}.`);
  return parts.join(" ");
}

export function IssuedEditReview({
  preview: serverPreview,
  emailed,
  body,
  saving,
  consent,
  stale,
  onReload,
  onSave,
  onBack,
  creditMemo,
  walkIn = creditMemo?.customer.isWalkIn,
  onRerunPreview,
  initialReason = "",
  onReason,
  lineChanges = [],
  saveFailed,
  orderNumber,
  mirror = false,
  soldAs = [],
  onStock,
  hideBalance,
  dates,
  orderWay,
  asked: refusedAsk,
}: {
  preview: InvoiceEditPreview;
  /** W-3600: an email of it went out, so its status reads "Sent". */
  emailed?: boolean | null;
  /** W-2582: the body the preview was asked with, sent again with the lines' answers. */
  body: ReviewBody;
  saving: boolean;
  /** Set when the server asked for consent: its own figures, shown and echoed, never computed here. */
  consent?: { storedTotal: number; newTotal: number; cause?: string } | null;
  /** A 409 INVOICE_STALE on save: the same notice the editor shows, here, since this step replaces it. */
  stale?: boolean;
  onReload?: () => void;
  /** W-1721: the optional reason, trimmed; absent when left empty. IF-1S.4 PR 4b: `shippedLines` only when a shipped line is cut. */
  onSave: (answers: {
    revisionReason?: string;
    shippedLines?: Array<{ orderItemId: string; answer: ShippedLineAnswerValue }>;
    /** W-3353: only when money left over was asked about. */
    paidCut?: PaidCutChoice;
  }) => void;
  onBack: () => void;
  /** W-1722: this invoice and its customer; with them a below-paid edit offers the credit memo for the difference. */
  creditMemo?: {
    customer: { id: string; businessName: string; isWalkIn?: boolean };
    invoice: MemoInvoice;
    /** The invoice's `updatedAt` this review was opened on, sent with the memo so a changed invoice is refused. */
    invoiceUpdatedAt?: string;
    /** The page's holder for the memo's key and "made" state, so Back and Review again does not lose them. */
    hold?: MemoHold;
    /** What was paid by an applied credit note or advance (not cash); a memo is made only for cash paid beyond the total. */
    nonCashPaid?: number;
  };
  /** A walk-in can't hold credit, so no memo is named; said here for a person who gets no `creditMemo`. */
  walkIn?: boolean;
  /** W-1884: re-run the edit preview on the same body; called when the server refuses a memo as more than is left to credit. */
  onRerunPreview?: () => unknown;
  /** W-2583: the page holds the typed reason, so a second review still has it. */
  initialReason?: string;
  onReason?: (reason: string) => void;
  /** W-2705: the lines changed on an invoice with no order. */
  lineChanges?: LineChange[];
  /** W-2705: the last save ended without success, so the list follows the stored invoice again. */
  saveFailed?: boolean;
  orderNumber?: string;
  /** W-2593: an undelivered order's draft: saving changes the order too. */
  mirror?: boolean;
  /** W-2602: the invoice's lines, so counts read the way each line is sold. */
  soldAs?: readonly SoldLine[];
  /** W-2602: the stock rows of the answer being saved, for the page's toast. */
  onStock?: (rows: Array<{ productId: string; pieces: number }>) => void;
  /** W-2593: the dry run can't count a picked credit memo, so no balance is promised. */
  hideBalance?: boolean;
  /** W-3148: label and "old → new" for each date this save moves. */
  dates?: string[][];
  /** W-3773: the way to the order, where the order takes what the invoice refuses. */
  orderWay?: ReactNode;
  /** W-3353: Save was refused with new figures: ask again, with nothing chosen. */
  asked?: PaidCutAsk;
}) {
  // W-2705: held from Save until it fails, so the saved invoice read before the page leaves can't rewrite the list.
  const [atSave, setAtSave] = useState<LineChange[]>();
  const changes = (!saveFailed && atSave) || lineChanges;
  const [reason, setReason] = useState(initialReason);
  // W-2582: no memo is offered again until the server has answered, and a failed check is said here.
  const [recheck, setRecheck] = useState<"checking" | "failed" | null>(null);
  const askAgain = () => {
    setRecheck("checking");
    Promise.resolve(onRerunPreview?.()).then(
      () => setRecheck(null),
      () => setRecheck("failed"),
    );
  };
  // W-2602: "Save changes" can open this instead of saving: say so to a screen reader.
  const headingRef = useRef<HTMLHeadingElement>(null);
  const questionRef = useRef<HTMLDivElement>(null);
  // Never off a notice that already took focus.
  useEffect(() => {
    if (document.activeElement === document.body)
      (questionRef.current ?? headingRef.current)?.focus();
  }, []);
  // W-3353: a question the save came back with takes the focus; a shelf answer picked after it drops its figures.
  const [dropped, setDropped] = useState<PaidCutAsk>();
  // W-3353: the choice and the figures it was made for, kept beside the shelf answers, so a second review has it too.
  type Pick = { of: string; answer: PaidCutChoice["answer"] };
  const client = useQueryClient();
  const memory = ["invoice-edit-picks", body.id, "paid"];
  const [pick, setPick] = useState(() => client.getQueryData<Pick>(memory));
  useEffect(() => {
    if (refusedAsk) questionRef.current?.focus();
  }, [refusedAsk]);
  const statusRef = useRef<HTMLParagraphElement>(null);
  // W-2583: the memo button goes with the form, so focus lands on the check's status line.
  const focusCheck = useRef(false);
  const memoClosed = () => {
    focusCheck.current = true;
    askAgain();
  };
  useEffect(() => {
    if (focusCheck.current) statusRef.current?.focus();
    focusCheck.current = false;
  }, [recheck]);
  // An invoice-led sale edit: the server priced the answers; show their own figures, as given.
  const sale = serverPreview.saleEdit;
  const cuts = sale?.shippedCuts ?? [];
  const answers = useAnsweredPreview(body, serverPreview, cuts);
  const asked = cuts.filter((c) => piecesBack(c) > 0); // no pieces to put back: both answers are the same
  const chosen = sale ? answers.chosen : undefined;
  const preview: InvoiceEditPreview = chosen
    ? {
        ...serverPreview,
        // A month filed since the check: the save's 409 set it, and no answer undoes it.
        route: serverPreview.route === "dated_note" ? "dated_note" : chosen.route,
        statusAfter: chosen.statusAfter,
        totalAfter: chosen.totalAfter,
        subtotalAfter: chosen.subtotalAfter,
        taxAfter: chosen.taxAfter,
        taxDifference: chosen.taxDifference,
        balanceAfter: chosen.balanceAfter,
      }
    : serverPreview;
  const retryable = !!chosen?.retryable;
  // A failed second check is a refusal when the server named one; anything else is "try again".
  const failed = (answers.error as { response?: { status?: number; data?: any } } | null)?.response;
  const failedCode: string | null =
    failed && (failed.status ?? 500) < 500 && !ASK_AGAIN.has(failed.data?.code)
      ? (failed.data?.code ?? null)
      : null;
  const unpriced = !!sale && !chosen;
  // No figures and no refusal once the check stops (failed, offline, empty reply) is "try again".
  const checkFailed = !!sale && !answers.checking && !failedCode && (unpriced || retryable);
  // W-1757: what the save would refuse, from the server's own judge. A consent ask is never one (it arrives as `consent`).
  const refusedReason = serverPreview.wouldRefuse ?? null;
  const about = {
    paid: serverPreview.paid,
    walkIn,
    creditedBefore: serverPreview.creditedBefore,
    cuts,
  };
  const saleRefusal = chosen?.wouldRefuse
    ? reviewRefusal(chosen.wouldRefuse, { ...chosen, ...about })
    : failedCode
      ? reviewRefusal(failedCode, { ...failed?.data, ...about })
      : null;
  const canSave =
    !unpriced &&
    preview.route === "in_place" &&
    !retryable &&
    !chosen?.wouldRefuse &&
    !refusedReason;
  // While a second check runs or has failed, Save stays where it is, switched off.
  const showSave = canSave || (!!sale && !refusedReason && (answers.checking || checkFailed));
  const memo =
    creditMemo && !creditMemo.customer.isWalkIn
      ? { customer: creditMemo.customer, invoice: creditMemo.invoice }
      : undefined;
  const planRefusal = refusedReason
    ? reviewRefusal(refusedReason, { ...serverPreview.refusal, ...about, reason: undefined })
    : null;
  // A notice then leads with "Back to the invoice", so "Back to editing" steps down.
  const backFirst =
    (!!recheck || serverPreview.creditedBefore > 0) &&
    [planRefusal, saleRefusal].some((r) => r?.door === "memo");
  // W-3353: the server offers a choice only when all the money left over is this invoice's.
  const offered = sale ? chosen?.choices : serverPreview.choices;
  const again = refusedAsk === dropped ? undefined : refusedAsk;
  const question = !canSave
    ? undefined
    : (again ??
      (offered
        ? { paid: preview.paid, total: preview.totalAfter as number, choices: offered }
        : undefined));
  const figures = JSON.stringify(
    question && [
      ...[question.paid, question.total, question.choices.credit],
      question.choices.correctPayment,
    ],
  );
  // Credit is today's result, so it starts chosen; after a refusal, or a choice made for other figures, nothing is.
  const kept = pick && pick.of === figures ? pick.answer : undefined;
  const answer = pick || again ? kept : "CREDIT";
  const choose = (picked: PaidCutChoice["answer"]) => {
    const next = { of: figures, answer: picked };
    setPick(next);
    client.setQueryDefaults(memory, { gcTime: Infinity });
    client.setQueryData(memory, next);
  };
  const credit = canSave && !question ? (chosen?.creditInAll ?? chosen?.creditCreated) : undefined;
  const saidBack = question?.choices.creditReturned; // the question says it itself
  const returned = canSave && !saidBack ? (sale ? chosen : preview)?.creditReturned : undefined; // W-2591, W-3415
  const out = chosen?.stock.filter((r) => r.pieces < 0) ?? [];
  const goesOut = out.length > 0;
  // W-2602: no shelf question while no answer to it could be saved.
  const answerable =
    !refusedReason &&
    preview.route !== "dated_note" &&
    !(sale && sale.byAnswer.KEPT.wouldRefuse && sale.byAnswer.CAME_BACK.wouldRefuse);
  const shelfQty = (orderItemId: string, pieces: number) => {
    const sold = soldAsOf(soldAs, (l) => l.orderItemId === orderItemId);
    return sold ? soldQty(pieces, sold) : pieces;
  };
  // All of it is applied credit or an advance: nobody paid.
  const nonCash = creditMemo?.nonCashPaid ?? 0;
  const { limited } = useStaffAccess(); // W-3599: a credit memo is the admin's
  const paidLabel = preview.paid > 0 && nonCash >= preview.paid ? "Credit used" : "Paid";
  return (
    <div className="mx-auto flex max-w-xl flex-col gap-4 p-6" data-testid="issued-edit-review">
      <h2 ref={headingRef} tabIndex={-1} className="text-lg font-semibold text-navy">
        What changes
      </h2>
      {canSave && (mirror || chosen?.orderBackToPending) && (
        <div className="text-sm text-navy">
          {mirror && <p>Order #{orderNumber} changes too.</p>}
          {chosen?.orderBackToPending && <p>Order #{orderNumber} goes back to Pending.</p>}
        </div>
      )}
      {chosen?.notice && <p className="text-sm text-navy">{chosen.notice}</p>}
      {stale && (
        <div
          role="alert"
          data-testid="invoice-stale-notice"
          className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-navy"
        >
          <p>{INVOICE_STALE_COPY}</p>
          <Button className="mt-2" variant="secondary" size="sm" onClick={onReload}>
            Reload
          </Button>
        </div>
      )}
      {preview.route === "credit_note" && limited && (
        // `excess` is not in this person's answer (open-answers.ts), so no figure and no cause is claimed.
        <p className="text-sm text-navy">{STAFF_ACCESS_COPY.belowPaid}</p>
      )}
      {preview.route === "credit_note" && preview.excess > 0 && (
        <p className="text-sm text-navy" data-testid="credit-memo-sums">
          {sumsSentence(preview, creditMemo?.nonCashPaid ?? 0)}
        </p>
      )}
      {preview.route === "credit_note" && preview.excess <= 0 && (
        // Nothing is left to credit; say why, in ONE sentence: earlier credit memos first, else applied credit or an advance.
        <>
          {preview.creditedBefore > 0 ? (
            <p className="text-sm text-navy">
              Earlier credit memos from this invoice: {formatMoney(preview.creditedBefore)}. Nothing
              more can be credited here.
            </p>
          ) : (
            (creditMemo?.nonCashPaid ?? 0) > 0 && (
              <p className="text-sm text-navy">
                {formatMoney(creditMemo?.nonCashPaid)} of what was paid is credit or an advance
                applied to this invoice. Take that back off the invoice instead of making a memo for
                it.
              </p>
            )
          )}
        </>
      )}
      {preview.route === "credit_note" && (limited || preview.excess <= 0) && (
        <Link className={DOOR_LINK} href={`/invoices/${body.id}`}>
          Open the invoice
        </Link>
      )}
      {preview.route === "credit_note" &&
        creditMemo &&
        preview.excess > 0 &&
        preview.totalAfter != null && (
          <div>
            <CreditMemoForDifference
              excess={preview.excess}
              overTotal={preview.totalAfter}
              reductionLines={preview.reductionLines}
              customer={creditMemo.customer}
              invoice={creditMemo.invoice}
              invoiceUpdatedAt={creditMemo.invoiceUpdatedAt}
              hold={creditMemo.hold}
              onExcessRefused={askAgain}
            />
          </div>
        )}
      {preview.route === "dated_note" && (
        <div className="flex flex-col items-start gap-1">
          <p role="alert" className="text-sm text-navy">
            {monthOf(preview.periodKey)} is a filed tax month, so this invoice can&apos;t be changed
            in place.
          </p>
          <Link className={DOOR_LINK} href={`/invoices/${body.id}`}>
            Open the invoice
          </Link>
        </div>
      )}
      {(answerable ? asked : []).map((c) => (
        <fieldset
          key={c.orderItemId}
          className="flex min-w-0 flex-col text-sm text-navy"
          data-testid="shipped-answer"
        >
          <legend className="break-words font-medium">{c.description}</legend>
          <p className="text-navy/80" data-testid={`shipped-cut-${c.orderItemId}`}>
            {shelfQty(c.orderItemId, c.delivered)} delivered, on the invoice{" "}
            {shelfQty(c.orderItemId, c.qtyBefore)} → {shelfQty(c.orderItemId, c.qtyAfter)}
          </p>
          {ANSWERS.map(({ value, label }) => {
            const on = answers.shippedLines.some(
              (l) => l.orderItemId === c.orderItemId && l.answer === value,
            );
            return (
              <label key={value} className="flex min-h-[44px] items-center gap-3">
                <input
                  type="radio"
                  name={`shelf-${c.orderItemId}`}
                  className="h-4 w-4 shrink-0"
                  checked={on}
                  disabled={saving}
                  onChange={() => {
                    setDropped(refusedAsk);
                    answers.pick(c.orderItemId, value);
                  }}
                />
                <span>
                  {label}
                  <span className="block text-xs text-navy/70">
                    {value === "CAME_BACK"
                      ? shelfWords(shelfQty(c.orderItemId, piecesBack(c)))
                      : "Stock stays as it is. You bill less."}
                  </span>
                </span>
              </label>
            );
          })}
        </fieldset>
      ))}
      {planRefusal && (
        <RefusalNotice
          testId="issued-edit-would-refuse"
          refusal={planRefusal}
          invoiceId={body.id}
          memo={memo}
          earlier={serverPreview.creditedBefore}
          onMemoClosed={memoClosed}
          checking={!!recheck}
        />
      )}
      {saleRefusal && (
        <RefusalNotice
          key={saleRefusal.sentence}
          refusal={saleRefusal}
          invoiceId={body.id}
          memo={memo}
          earlier={serverPreview.creditedBefore}
          onMemoClosed={memoClosed}
          checking={!!recheck}
        />
      )}
      {TAKEN_ON_ORDER.has(refusedReason ?? chosen?.reason ?? chosen?.wouldRefuse ?? "") && orderWay}
      {/* Kept mounted so a screen reader hears the words arrive; Try again moves focus here. */}
      <p
        ref={statusRef}
        tabIndex={-1}
        role="status"
        className={answers.checking || recheck === "checking" ? "text-sm text-navy" : "sr-only"}
      >
        {answers.checking || recheck === "checking" ? "Checking what changes…" : ""}
      </p>
      {checkFailed && (
        <div role="alert" className="flex flex-col items-start gap-1">
          <p className="text-sm text-navy">We couldn&apos;t check this just now.</p>
          <Button
            variant="secondary"
            className="min-h-[44px]"
            onClick={() => {
              statusRef.current?.focus();
              answers.retry();
            }}
          >
            Try again
          </Button>
        </div>
      )}
      {recheck === "failed" && (
        <div role="alert" className="flex flex-col items-start gap-1">
          <p className="text-sm text-navy">We couldn&apos;t check this just now.</p>
          <Button variant="secondary" className="min-h-[44px]" onClick={askAgain}>
            Try again
          </Button>
        </div>
      )}
      {!sale && preview.route === "through_order" && (
        <p className="text-sm text-navy">This invoice changes through its order.</p>
      )}
      {!sale && preview.stockOwner === "none" && preview.stockEffect.length > 0 && (
        <div className="flex flex-col items-start text-xs text-navy/70">
          <p>This invoice doesn&apos;t track stock, so nothing moves.</p>
          <Link className={DOOR_LINK} href="/inventory">
            Adjust stock in Inventory
          </Link>
        </div>
      )}
      {canSave && changes.length > 0 && (
        <ul aria-label="Lines that change" className="flex flex-col gap-2 text-sm text-navy">
          {changes.map((c) => (
            <li key={c.key} className="break-words">
              <p className="font-medium">{c.title}</p>
              {c.detail}
            </li>
          ))}
        </ul>
      )}
      {returned ? (
        <p className="text-sm font-medium text-navy" data-testid="credit-returned">
          {fmt(returned)} of applied credit goes back to{" "}
          {creditMemo?.customer.businessName ?? "the customer"}
        </p>
      ) : null}
      {credit ? (
        <div className="flex flex-col items-start text-sm text-navy" data-testid="credit-created">
          <p className="font-medium">
            {fmt(credit)} becomes credit for {creditMemo?.customer.businessName ?? "the customer"}
          </p>
          {creditMemo && (
            <p className="text-xs text-navy/70">
              After you save, find it on {creditMemo.customer.businessName}&apos;s Billing tab to
              hand it back or use it.
            </p>
          )}
        </div>
      ) : null}
      {question && (
        <PaidCutQuestion
          ref={questionRef}
          {...question}
          value={answer}
          onChange={choose}
          disabled={saving}
          creditHint={
            creditMemo && (
              <span className="block text-xs text-navy/70">
                After you save, find it on {creditMemo.customer.businessName}&apos;s Billing tab to
                hand it back or use it.
              </span>
            )
          }
        />
      )}
      {canSave && !sale && !question && preview.creditCreated ? (
        <p className="text-sm font-medium text-navy" data-testid="paid-cut-credit">
          {formatMoney(preview.creditCreated)} becomes customer credit.
        </p>
      ) : null}
      {canSave && preview.goodsInvoice && (
        <p className="text-sm font-medium text-navy" data-testid="goods-invoice">
          {fmt(preview.goodsInvoice.total)} goes on a new invoice.
          {preview.goodsInvoice.owed > 0 &&
            ` ${creditMemo?.customer.businessName ?? "The customer"} owes ${fmt(preview.goodsInvoice.owed)} on it.`}
        </p>
      )}
      {canSave && consent && (
        <p role="alert" className="text-sm text-navy">
          This invoice&apos;s total was set{" "}
          {consent.cause === "OLDER_TAX" ? "at an older tax rate" : "by hand"}:{" "}
          {fmt(consent.storedTotal)} now becomes {fmt(consent.newTotal)}.
        </p>
      )}
      {canSave && (
        <dl className="grid grid-cols-2 gap-2 text-sm text-navy">
          <dt>Total</dt>
          <dd>
            {fmt(preview.totalBefore)} → {fmt(question?.total ?? preview.totalAfter)}
          </dd>
          {preview.taxDifference != null && preview.taxDifference !== 0 && (
            <>
              <dt>Tax</dt>
              <dd>
                {fmt(preview.taxBefore)} → {fmt(preview.taxAfter)}
              </dd>
            </>
          )}
          <dt>{paidLabel}</dt>
          <dd>{fmt(question?.paid ?? preview.paid)}</dd>
          {!hideBalance && (
            <>
              <dt>New balance</dt>
              <dd>{fmt(preview.balanceAfter)}</dd>
            </>
          )}
          {dates?.map(([label, moved]) => (
            <Fragment key={label}>
              <dt>{label}</dt>
              <dd>{moved}</dd>
            </Fragment>
          ))}
          <dt>Status</dt>
          <dd>
            {emailed && (preview.statusAfter ?? preview.statusBefore) === "SENT"
              ? "Sent"
              : (STATUS[(preview.statusAfter ?? preview.statusBefore) as InvoiceStatus] ??
                preview.statusBefore)}
          </dd>
        </dl>
      )}
      {/* With cut lines on screen each one already says what goes back; only stock going out is added. */}
      {canSave && chosen && (goesOut || asked.length === 0) && (
        <p className="text-xs text-navy/70">
          {goesOut
            ? `Stock goes out: ${stockCount(out, soldAs)}.`
            : chosen.stock.some((r) => r.pieces > 0)
              ? "The pieces go back on the shelf."
              : "Stock doesn't change."}
        </p>
      )}
      {canSave && !chosen && preview.stockEffect.length > 0 && preview.stockOwner === "order" && (
        <p className="text-xs text-navy/70">
          Stock stays with the order. This edit doesn&apos;t move it.
        </p>
      )}
      {showSave && !mirror && (
        <label className="flex flex-col gap-1 text-sm text-navy">
          Why are you changing this? (optional)
          <input
            type="text"
            maxLength={500}
            value={reason}
            onChange={(e) => {
              setReason(e.target.value);
              onReason?.(e.target.value);
            }}
            className="rounded-md border border-navy/20 px-2 py-1"
          />
          <span className="text-xs text-navy/70">{reason.length}/500</span>
        </label>
      )}
      <div className="flex gap-2">
        {showSave && (
          <Button
            className="min-h-[44px]"
            onClick={() => {
              onStock?.(chosen?.stock ?? []);
              setAtSave(lineChanges);
              const why = reason.trim();
              const { shippedLines } = answers;
              onSave({
                ...(why ? { revisionReason: why } : {}),
                ...(cuts.length > 0 && shippedLines ? { shippedLines } : {}),
                ...(question ? { paidCut: paidCutOf(answer!, question.choices) } : {}),
              });
            }}
            loading={saving}
            disabled={saving || !canSave || (!!question && !answer)}
          >
            {consent ? `Save at ${fmt(consent.newTotal)}` : mirror ? "Save both" : "Save changes"}
          </Button>
        )}
        <Button
          className="min-h-[44px]"
          variant={showSave || backFirst ? "secondary" : "primary"}
          onClick={onBack}
          disabled={saving}
        >
          {mirror ? "Back" : "Back to editing"}
        </Button>
      </div>
    </div>
  );
}
