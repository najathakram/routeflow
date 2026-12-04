"use client";

import * as React from "react";
import Link from "next/link";
import { useQueryClient } from "@tanstack/react-query";
import { Button, Modal, useToast } from "@routeflow/ui/web";
import { API_ERROR_CODES } from "@routeflow/types";
import { fmt } from "@/lib/formatting";
import { useOptionalAuth } from "@/lib/auth-context";
import { seesStaffControls } from "@/lib/default-unit-line";
import { useDeniedGroups } from "@/lib/api/my-permissions";
import { useHasAddon } from "@/lib/api/tobacco";
import { ORDERS_INLINE_RETURNS_ADDON } from "@/lib/api/addons";
import { useReturn, type Return } from "@/lib/api/returns";
import { useVoidPreview } from "@/lib/api/credit-notes";
import { useUndoReturn } from "@/lib/api/inline-returns";
import { returnedItemQtyText } from "@/lib/return-line-qty";

/** B1660 PR-1: a staff role, ORDERS and FINANCE not denied (the undo voids a memo, R7), and the inline-returns addon on. */
export type UndoAccess = "allowed" | "ask-manager" | "contact-support";
export function useUndoReturnAccess(): UndoAccess {
  const role = useOptionalAuth()?.user?.role;
  const denied = useDeniedGroups();
  const hasAddon = useHasAddon(ORDERS_INLINE_RETURNS_ADDON);
  if (!seesStaffControls(role) || denied.includes("ORDERS") || denied.includes("FINANCE"))
    return "ask-manager";
  return hasAddon ? "allowed" : "contact-support";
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
        `${returnedItemQtyText({ ...i, kind: "INLINE" })} of ${i.product?.name ?? "this item"} go back out of stock`,
    );
}

type Refused = "cash" | "consumed" | "retry" | "gone";
export const REFUSED_COPY: Record<Refused, string> = {
  cash: "This return was paid back in cash, card or check, so it can't be undone here.",
  consumed: "Some of this credit was already used, so it can't be taken back.",
  retry: "Something changed while you were undoing this. Try again.",
  gone: "This return was already undone.",
};
const REFUSED_BY_CODE = new Map<unknown, Refused>([
  [API_ERROR_CODES.RETURN_REFUNDED_CASH, "cash"],
  [API_ERROR_CODES.RETURN_CREDIT_CONSUMED, "consumed"],
  [API_ERROR_CODES.RETURN_CANCEL_RETRY, "retry"],
]);

/** B1660 PR-1: the confirm before the EXISTING inline cancel; every refusal is fixed copy by code with one real exit. */
export function UndoReturnSheet({
  open,
  onClose,
  returnId,
  creditNoteId,
  from = "return",
}: {
  open: boolean;
  onClose: () => void;
  returnId: string;
  creditNoteId?: string | null;
  from?: "return" | "memo";
}) {
  const { toast } = useToast();
  const { data: ret, refetch } = useReturn(returnId);
  const preview = useVoidPreview(creditNoteId ?? "", open && !!creditNoteId);
  const undo = useUndoReturn();
  const queryClient = useQueryClient();
  const sent = React.useRef(false);
  const [refused, setRefused] = React.useState<Refused | null>(null);
  React.useEffect(() => {
    if (open) setRefused(null);
  }, [open]);

  const credit = Number(ret?.creditNote?.amount ?? ret?.refundAmount ?? 0);
  const invoices = preview.data?.invoices ?? [];
  const writtenOff = invoices.find((i) => i.statusBefore === "WRITTEN_OFF");
  const stock = ret ? stockLines(ret) : [];
  const memo = from === "memo";
  // L1: the guards below read the preview, so an errored preview must not leave the primary enabled.
  const previewFailed = !!creditNoteId && preview.isError;
  // Smooth-it 2: until the return and the preview are in, the sheet claims nothing about stock or credit.
  const loading = !ret || preview.isLoading;

  const confirm = async () => {
    if (!ret || sent.current) return;
    sent.current = true;
    setRefused(null);
    // mutateAsync, not mutate's per-call onSuccess: the hook waits for the refetches, and on the memo page the memo comes back
    // VOID meanwhile, which unmounts this sheet. A per-call callback dies with the sheet; the promise does not (r2-a #1).
    const creditTakenBack = ret.creditNote ? credit : null;
    try {
      await undo.mutateAsync({ id: ret.id, kind: "INLINE" });
    } catch (err) {
      // The ref is released only after the re-read below: no re-post meanwhile.
      try {
        const why = REFUSED_BY_CODE.get(
          (err as { response?: { data?: { code?: unknown } } })?.response?.data?.code,
        );
        if (why) return setRefused(why);
        // M2: an uncoded refusal may be "already cancelled": refresh the memo page, then re-read the return.
        void queryClient.invalidateQueries({ queryKey: ["credit-notes"] });
        const fresh = await refetch();
        if (fresh?.data?.status === "CANCELLED") return setRefused("gone");
        toast({ title: "Couldn't undo this return. Nothing was changed.", variant: "error" });
      } finally {
        sent.current = false;
      }
      return;
    }
    sent.current = false;
    onClose();
    toast({
      title:
        creditTakenBack !== null ? `Undone. ${fmt(creditTakenBack)} credit taken back.` : "Undone.",
      variant: "success",
    });
  };

  const exit =
    refused === "cash" || refused === "gone" || writtenOff || (refused === "consumed" && memo) ? (
      <Button className="w-full" onClick={onClose} data-testid="undo-exit-close">
        Close
      </Button>
    ) : refused === "consumed" ? (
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
          disabled={!ret || undo.isPending || preview.isLoading || previewFailed}
        >
          {refused === "retry" ? "Try again" : memo ? "Undo credit memo" : "Undo return"}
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
        ) : writtenOff ? (
          <p role="alert" className="rounded-lg bg-danger/10 px-3 py-2 text-danger">
            This credit was used on a written-off invoice ({writtenOff.invoiceNumber}). Contact
            support to undo this return.
          </p>
        ) : (
          <>
            {ret?.creditNote && <p>The {fmt(credit)} credit is taken back.</p>}
            {stock.length ? (
              stock.map((s) => <p key={s}>{s}</p>)
            ) : (
              <p>Nothing goes in or out of stock.</p>
            )}
            {invoices.map((i) => (
              <p key={i.invoiceId}>
                {i.invoiceNumber} will owe {fmt(Number(i.amount))} again.
              </p>
            ))}
          </>
        )}
        {previewFailed && (
          <div role="alert" className="rounded-lg bg-danger/10 px-3 py-2 text-danger">
            <p>Couldn&apos;t load what this changes.</p>
            <Button variant="ghost" size="sm" onClick={() => void preview.refetch()}>
              Try again
            </Button>
          </div>
        )}
        {refused && (
          <p role="alert" className="rounded-lg bg-danger/10 px-3 py-2 text-danger">
            {REFUSED_COPY[refused]}
          </p>
        )}
      </div>
    </Modal>
  );
}
