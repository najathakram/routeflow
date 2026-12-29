"use client";

import { orderLineName } from "@/lib/product-display";
import * as React from "react";
import Link from "next/link";
import { useQueryClient } from "@tanstack/react-query";
import { Button, Modal, useToast } from "@routeflow/ui/web";
import { API_ERROR_CODES, type InlineUndoPreview } from "@routeflow/types";
import { roundMoney } from "@routeflow/pricing";
import { calendarDaysUntil, fmt, fmtCalendarDate } from "@/lib/formatting";
import { useOptionalAuth } from "@/lib/auth-context";
import { seesStaffControls } from "@/lib/default-unit-line";
import { useDeniedGroups } from "@/lib/api/my-permissions";
import { useHasAddon } from "@/lib/api/tobacco";
import { ORDERS_INLINE_RETURNS_ADDON } from "@/lib/api/addons";
import { useReturn, type Return } from "@/lib/api/returns";
import { useUndoPreview, useUndoReturn } from "@/lib/api/inline-returns";
import type { UndoKind, UndoSaid } from "@/lib/api/inline-returns";
import { returnedItemQtyText } from "@/lib/return-line-qty";

/**
 * B1660 PR-1: a staff role, ORDERS and FINANCE not denied (the undo voids a memo, R7), and, for an INLINE return, the
 * inline-returns addon on. PR-2b: the STANDARD undo routes (POST /returns/:id/undo, GET undo-preview) carry no add-on gate,
 * so a STANDARD return never reads it; the INLINE cancel keeps its gate until PR-5.
 */
export type UndoAccess = "allowed" | "ask-manager" | "contact-support";
export function useUndoReturnAccess(kind: UndoKind): UndoAccess {
  const role = useOptionalAuth()?.user?.role;
  const denied = useDeniedGroups();
  const hasAddon = useHasAddon(ORDERS_INLINE_RETURNS_ADDON);
  if (!seesStaffControls(role) || denied.includes("ORDERS") || denied.includes("FINANCE"))
    return "ask-manager";
  return kind === "STANDARD" || hasAddon ? "allowed" : "contact-support";
}

export const UNDO_ACCESS_COPY: Record<Exclude<UndoAccess, "allowed">, string> = {
  "ask-manager": "Ask your manager to undo this return.",
  "contact-support": "Contact support to undo this return.",
};

/** Applied (stock moved) exactly as the server's `wasApplied`: REFUNDED, or RECEIVED and not held. */
function stockLines(ret: Return): string[] {
  const applied = ret.status === "REFUNDED" || (ret.status === "RECEIVED" && !ret.holdReason);
  if (!applied) return [];
  return ret.items
    .filter((i) => i.restock)
    .map(
      (i) =>
        `${returnedItemQtyText({ ...i, kind: "INLINE" })} of ${orderLineName(i) ?? "this item"} go back out of stock`,
    );
}

type Refused =
  "cash" | "consumed" | "retry" | "gone" | "pending" | "legacy" | "nothing" | "written-off";
export const REFUSED_COPY: Record<Refused, string> = {
  cash: "This return was paid back in cash, card or check, so it can't be undone here.",
  consumed: "Some of this credit was already used, so it can't be taken back.",
  retry: "Something changed while you were undoing this. Try again.",
  gone: "This return was already undone.",
  // PR-2b: the codes the STANDARD undo adds (PR-2a). One exit each: PENDING re-reads, NOTHING_BILLED goes to stock, the rest close.
  pending: "The credit memo for this return is still being made. Try again in a moment.",
  legacy: "This return is too old to undo here: how it was refunded isn't on file.",
  nothing:
    "Nothing was billed, so there's no credit to undo. If the count is wrong, fix it in stock.",
  "written-off":
    "This credit memo paid an invoice that was written off, so the return can't be undone.",
};
const REFUSED_BY_CODE = new Map<unknown, Refused>([
  [API_ERROR_CODES.RETURN_REFUNDED_CASH, "cash"],
  [API_ERROR_CODES.RETURN_CREDIT_CONSUMED, "consumed"],
  [API_ERROR_CODES.RETURN_CANCEL_RETRY, "retry"],
  [API_ERROR_CODES.RETURN_UNDO_CREDIT_PENDING, "pending"],
  [API_ERROR_CODES.RETURN_UNDO_LEGACY, "legacy"],
  [API_ERROR_CODES.RETURN_UNDO_NOTHING_BILLED, "nothing"],
  [API_ERROR_CODES.RETURN_UNDO_WRITTEN_OFF, "written-off"],
  [API_ERROR_CODES.INVOICE_WRITTEN_OFF_LOCKED, "written-off"],
]);

/** W-3361: what the undo changes on the sale's other returns, one sentence each. A new memo has no number before the press. */
function alsoChanged(said?: Pick<InlineUndoPreview, "memosReplaced" | "cashLeft">, done = false) {
  const is = done ? "was" : "is";
  const lines = (said?.memosReplaced ?? []).map(({ from, to }) => {
    const next = to && (done ? `${to.number} of ${fmt(to.amount)}` : `one of ${fmt(to.amount)}`);
    if (!from)
      return done
        ? `Credit memo ${next} was issued.`
        : `A new credit memo of ${fmt(to!.amount)} is issued.`;
    return `Credit memo ${from.number} of ${fmt(from.amount)} ${is} ${next ? `replaced by ${next}` : "taken back"}.`;
  });
  if (said?.cashLeft) lines.push(`${fmt(said.cashLeft)} was paid out for goods that aren't back.`);
  return lines;
}
/** ", late since Dec 12, 2026" or ", due Jan 27, 2027"; nothing without a due day. */
const dueWords = (due: string | Date | null) => {
  const day = due ? new Date(due).toISOString() : null;
  if (!day) return "";
  return `, ${(calendarDaysUntil(day) ?? 0) < 0 ? "late since" : "due"} ${fmtCalendarDate(day)}`;
};

/** W-3361: why the older invoice isn't offered. */
const olderStays = (n: string | null, amount: number) => ({
  SEVERAL: "The goods aren't all on one invoice, so those stay as they are.",
  CLOSED: `${n} stays as it is: it was voided, written off or moved to another customer.`,
  TILL: `${n} stays as it is: it was paid at the till, and that day's count includes it.`,
  SHORT: `${n} stays as it is: less than ${fmt(amount)} was paid on it in money.`,
});

/** B1660 PR-1: the confirm before the EXISTING inline cancel; every refusal is fixed copy by code with one real exit. */
export function UndoReturnSheet({
  open,
  onClose,
  returnId,
  creditNoteId,
  from = "return",
  kind = "INLINE",
}: {
  open: boolean;
  onClose: () => void;
  returnId: string;
  creditNoteId?: string | null;
  from?: "return" | "memo";
  kind?: UndoKind;
}) {
  const { toast } = useToast();
  const { data: ret, refetch } = useReturn(returnId);
  const standard = kind === "STANDARD";
  const up = useUndoPreview(returnId, open, kind);
  const undo = useUndoReturn();
  const queryClient = useQueryClient();
  // "Adjust stock" opens the inventory page: an operator without the catalog group gets Close instead of a link to a wall.
  const denied = useDeniedGroups();
  const canAdjustStock = !denied.includes("CATALOG");
  const sent = React.useRef(false);
  const [refused, setRefused] = React.useState<Refused | null>(null);
  const [undoneOn, setUndoneOn] = React.useState<UndoSaid["cashInvoice"]>(null);
  React.useEffect(() => {
    if (open) setRefused(null);
  }, [open]);

  const credit = standard
    ? (up.data?.creditRemoved ?? 0)
    : Number(ret?.creditNote?.amount ?? ret?.refundAmount ?? 0);
  // W-3361: what was paid out of the credit goes on a new invoice; nobody to bill is the "consumed" refusal, with the amount.
  const cash = up.data?.cash;
  const ofOthers = cash?.ofOthers ?? 0;
  const ownCash = roundMoney((cash?.amount ?? 0) - ofOthers);
  const paidOut = `paid out${cash?.inCash ? " in cash" : ""}`;
  const nobodyToBill = !!cash && !cash.canBill;
  const blocked = nobodyToBill || !!cash?.overCredited;
  // The other place for the balance; set to the new invoice again whenever something new was read.
  const older = cash?.canBill && !denied.includes("FINANCE") ? cash.older : null;
  const pick = older && "invoiceId" in older ? older : null;
  const [onOlder, setOnOlder] = React.useState(false);
  React.useEffect(() => setOnOlder(false), [open, cash]);
  const theCash = cash?.inCash ? "cash" : "paid-out credit";
  const stillCredit = roundMoney(credit - ownCash);
  const hasCredit = standard ? credit > 0 : !!ret?.creditNote;
  // Only cash of the sale's other returns gives them a new memo beside the bill; without it a memo just gets smaller.
  const newMemos = (ofOthers > 0 ? (up.data?.memosReplaced ?? []) : []).flatMap(({ to }) =>
    to ? [fmt(to.amount)] : [],
  );
  const gives = `gives ${newMemos.length > 1 ? "new credit memos" : "a new credit memo"} of ${newMemos.join(" and ")}`;
  const stock = standard
    ? (up.data?.stock ?? []).map((s) => {
        const found = ret?.items.find((i) => i.productId === s.productId);
        const name = found ? orderLineName(found) : undefined;
        return `${s.quantity} ${s.quantity === 1 ? "piece" : "pieces"} of ${name ?? "this item"} go back out of stock`;
      })
    : ret
      ? stockLines(ret)
      : [];
  const memo = from === "memo";
  // The preview answers a refusal with its code: that is the sheet's refusal, with no confirm behind it. "Retry" is only read again.
  const upSaid = (up.error as { response?: { data?: UndoSaid } })?.response?.data;
  const upRefused = ret?.status === "CANCELLED" ? "gone" : REFUSED_BY_CODE.get(upSaid?.code);
  const previewRefusal = up.isError && upRefused && upRefused !== "retry" ? upRefused : null;
  // After a "retry" the preview was read again, so what it says now wins over the last answer.
  const shown = previewRefusal ?? (blocked ? "consumed" : refused);
  // L1: the guards below read the preview, so an errored preview must not leave the primary enabled.
  const previewFailed = up.isError && !previewRefusal;
  // Smooth-it 2: until the return and the preview are in, the sheet claims nothing about stock or credit.
  const loading = !ret || up.isLoading;
  // PENDING's one exit: read the preview again, then the Undo button is back.
  const readAgain = () => {
    setRefused(null);
    void refetch();
    return up.refetch();
  };

  const confirm = async () => {
    if (!ret || sent.current) return;
    sent.current = true;
    setRefused(null);
    // mutateAsync, not mutate's per-call onSuccess: the hook waits for the refetches, and on the memo page the memo comes back
    // VOID meanwhile, which unmounts this sheet. A per-call callback dies with the sheet; the promise does not (r2-a #1).
    const creditTakenBack = hasCredit ? credit : null;
    const press = {
      id: ret.id,
      kind: standard ? ("STANDARD" as const) : ("INLINE" as const),
      // the server bills only what this page showed; an older server never says, so nothing is sent
      expectedCash: cash === undefined ? undefined : (cash?.amount ?? 0),
      ...(onOlder && pick && { olderInvoiceId: pick.invoiceId, olderOwes: pick.owes }),
    };
    let done;
    try {
      done = await undo.mutateAsync(press);
    } catch (err) {
      // The ref is released only after the re-read below: no re-post meanwhile.
      try {
        const said = (err as { response?: { data?: UndoSaid } })?.response?.data;
        const why = REFUSED_BY_CODE.get(said?.code);
        // Read again before the next press can post: it must agree to what is true now.
        if (why === "retry") {
          setOnOlder(false);
          await readAgain();
        }
        if (why) return setRefused(why);
        // M2: an uncoded refusal may be "already cancelled": refresh the memo page, then re-read the return.
        void queryClient.invalidateQueries({ queryKey: ["credit-notes"] });
        const fresh = await refetch();
        if (fresh?.data?.status === "CANCELLED") {
          // The first answer was lost. Asked again, the server refuses and names the invoice.
          const again =
            cash && !said
              ? await undo
                  .mutateAsync(press)
                  .catch((e) => e?.response?.data as UndoSaid | undefined)
              : said;
          setUndoneOn(again?.cashInvoice ?? null);
          return setRefused("gone");
        }
        toast({ title: "Couldn't undo this return. Nothing was changed.", variant: "error" });
      } finally {
        sent.current = false;
      }
      return;
    }
    sent.current = false;
    const billed = done?.cashInvoice;
    onClose();
    toast({
      title: billed
        ? billed.paidFrom
          ? `Undone. ${billed.paidFrom.invoiceNumber} now owes ${fmt(billed.paidFrom.owes)}. The ${theCash} is on invoice ${billed.invoiceNumber}, already paid.`
          : `Undone. The ${fmt(billed.amount)} ${paidOut} is on invoice ${billed.invoiceNumber}.`
        : creditTakenBack !== null
          ? `Undone. ${fmt(creditTakenBack)} credit taken back.`
          : "Undone.",
      description: alsoChanged(done, true).join(" ") || undefined,
      variant: "success",
    });
  };

  const exit =
    shown === "pending" ? (
      <Button className="w-full" onClick={() => void readAgain()}>
        Try again
      </Button>
    ) : shown === "nothing" && canAdjustStock ? (
      <Link className="text-sm font-medium text-accent-deep underline" href="/inventory">
        Adjust stock
      </Link>
    ) : shown === "cash" ||
      shown === "gone" ||
      shown === "legacy" ||
      shown === "nothing" ||
      shown === "written-off" ||
      (shown === "consumed" && memo) ? (
      <Button className="w-full" onClick={onClose} data-testid="undo-exit-close">
        Close
      </Button>
    ) : shown === "consumed" ? (
      <Link
        className="text-sm font-medium text-accent-deep underline"
        href={`/credit-notes/${creditNoteId}`}
      >
        See where it was used
      </Link>
    ) : (
      <>
        <Button variant="ghost" onClick={onClose} disabled={undo.isPending}>
          Keep it
        </Button>
        <Button
          variant="danger"
          className="w-full sm:w-auto"
          onClick={() => void confirm()}
          loading={undo.isPending}
          disabled={loading || undo.isPending || previewFailed}
        >
          {shown === "retry" ? "Try again" : memo ? "Undo credit memo" : "Undo return"}
        </Button>
      </>
    );

  return (
    <Modal
      open={open}
      onClose={undo.isPending ? () => undefined : onClose}
      title={`Undo ${memo ? "credit memo" : "return"}${
        (memo ? ret?.creditNote?.creditNoteNumber : ret?.returnNumber)
          ? ` ${memo ? ret?.creditNote?.creditNoteNumber : ret?.returnNumber}`
          : ""
      }?`}
      footer={exit}
    >
      <div className="space-y-2 text-sm text-navy">
        {loading ? (
          <p>Checking what this changes…</p>
        ) : previewRefusal || blocked || shown === "gone" ? null : (
          <>
            {hasCredit && stillCredit > 0 && <p>The {fmt(stillCredit)} credit is taken back.</p>}
            {cash?.canBill && (
              <p>
                {ownCash > 0 &&
                  (stillCredit > 0
                    ? `${fmt(ownCash)} of this return's credit was ${paidOut}. `
                    : `The ${fmt(ownCash)} credit of this return was ${paidOut}. `)}
                {ofOthers > 0 && `${fmt(ofOthers)} was ${paidOut} for goods that aren't back. `}
                {newMemos.length === 0
                  ? `Undo puts ${fmt(cash.amount)} back on the customer's balance${pick ? "" : ", on a new invoice"}.`
                  : `Undo ${pick ? `bills the ${fmt(cash.amount)}` : `puts ${fmt(cash.amount)} on a new invoice`} and ${gives}.`}
                {!pick && " Voiding that invoice waives the amount, and the return stays undone."}
              </p>
            )}
            {cash && older && "why" in older && (
              <p>{olderStays(older.invoiceNumber, cash.amount)[older.why]}</p>
            )}
            {cash && pick && (
              <fieldset className="space-y-1">
                <legend className="mb-1 font-medium">Where should it go?</legend>
                {[false, true].map((o) => (
                  <label key={String(o)} className="flex min-h-11 items-start gap-2 py-1">
                    <input
                      type="radio"
                      name="undo-cash-goes"
                      className="mt-1"
                      checked={onOlder === o}
                      disabled={undo.isPending}
                      onChange={() => setOnOlder(o)}
                    />
                    <span>
                      <span className="font-medium">
                        {o ? `On ${pick.invoiceNumber}.` : "On a new invoice."}
                      </span>{" "}
                      {o
                        ? `It will ${pick.opensAgain ? "open again and " : ""}owe ${fmt(pick.owes)}${dueWords(pick.dueDate)}. The ${theCash} gets its own invoice, already paid.`
                        : `It says what the ${fmt(cash.amount)} is for. Voiding it waives the amount, and the return stays undone.`}
                    </span>
                  </label>
                ))}
              </fieldset>
            )}
            {alsoChanged(up.data).map((s) => (
              <p key={s}>{s}</p>
            ))}
            {stock.length ? (
              stock.map((s) => <p key={s}>{s}</p>)
            ) : (
              <p>Nothing goes in or out of stock.</p>
            )}
            {up.data?.invoices
              // The picked invoice's own line above already says all it will owe.
              ?.filter((i) => !(onOlder && i.invoiceId === pick?.invoiceId))
              .map((i) => (
                <p key={i.invoiceId}>
                  {i.invoiceNumber} will owe {fmt(Number(i.amount))} again.
                </p>
              ))}
          </>
        )}
        {previewFailed && shown !== "gone" && (
          <div role="alert" className="rounded-lg bg-danger/10 px-3 py-2 text-danger">
            <p>Couldn&apos;t load what this changes.</p>
            <Button variant="ghost" size="sm" onClick={() => void readAgain()}>
              Try again
            </Button>
          </div>
        )}
        {shown && !loading && (
          <p role="alert" className="rounded-lg bg-danger/10 px-3 py-2 text-danger">
            {shown === "consumed" && nobodyToBill
              ? `${fmt(cash.amount)} of this credit was ${paidOut} and this customer can't be billed, so the return can't be undone.`
              : shown === "written-off" && upSaid?.invoiceNumber
                ? `This credit was used on a written-off invoice (${upSaid.invoiceNumber}). Contact support to undo this return.`
                : REFUSED_COPY[shown]}
            {shown === "gone" &&
              undoneOn &&
              ` The ${fmt(undoneOn.amount)} paid out is on invoice ${undoneOn.invoiceNumber}${undoneOn.paidFrom ? `, paid from ${undoneOn.paidFrom.invoiceNumber}, which owes ${fmt(undoneOn.paidFrom.owes)}` : ""}.`}
          </p>
        )}
      </div>
    </Modal>
  );
}
