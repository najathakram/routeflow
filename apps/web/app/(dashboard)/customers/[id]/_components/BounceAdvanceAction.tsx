"use client";

// W-1649: extracted so customers/[id]/page.tsx (pinned by common/size-ratchet.spec.ts) adds just an import and one
// render call. "Mark check bounced" for a check kept whole as credit (an advance with no payment row): the credit is
// removed and the invoices it paid reopen. Every figure comes from the server (`bounce-impact`); no money math here.
import * as React from "react";
import { roundMoney } from "@routeflow/pricing";
import { API_ERROR_CODES } from "@routeflow/types";
import { paidBackCreditCopy, paidBackDoneCopy } from "@routeflow/types/payment-void-reason-copy";
import { Button, Modal, useToast } from "@routeflow/ui/web";
import {
  useAdvanceBounceImpact,
  useBounceAdvance,
  type AdvancePaymentHistoryRow,
} from "@/lib/api/customers";
import { useMayRefundMoney } from "@/lib/api/refunds";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { WriteButton } from "@/lib/read-only-gate";
import { fmt, fmtDate } from "@/lib/formatting";

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/**
 * The actions under one advance row of the history card: "Mark check bounced" (a live kept-whole check) and the Refund
 * button (moved here unchanged from page.tsx, which is pinned by the size ratchet).
 */
export function AdvanceRowActions({
  customerId,
  advance,
  mayRefund,
  onRefund,
}: {
  customerId: string;
  advance: AdvancePaymentHistoryRow;
  mayRefund: boolean;
  onRefund: (advance: AdvancePaymentHistoryRow) => void;
}) {
  return (
    <>
      <BounceAdvanceAction customerId={customerId} advance={advance} />
      {mayRefund && advance.available !== false && Number(advance.balance) > 0 && (
        <Button
          size="sm"
          variant="secondary"
          className="mt-2"
          aria-label={`Refund ${fmt(Number(advance.balance))} left on the advance of ${fmtDate(advance.createdAt)}`}
          onClick={() => onRefund(advance)}
        >
          Refund
        </Button>
      )}
    </>
  );
}

/** Renders nothing unless the row is a live kept-whole check and the person may handle customer money (FINANCE). */
export function BounceAdvanceAction({
  customerId,
  advance,
}: {
  customerId: string;
  advance: AdvancePaymentHistoryRow;
}) {
  const [open, setOpen] = React.useState(false);
  const { toast } = useToast();
  const may = useMayRefundMoney(); // the same gate as the Refund button: OPERATOR / TENANT_ADMIN with Finance on
  const impact = useAdvanceBounceImpact(customerId, advance.id, open);
  const bounce = useBounceAdvance(customerId);
  const sent = React.useRef(false); // a second click before React re-renders the disabled button
  if (advance.checkBounced)
    return <p className="mt-0.5 text-xs text-amber-700">Check bounced · credit removed</p>;
  if (!may || !advance.bounceable) return null;

  const ref = advance.reference ? ` ${advance.reference}` : "";
  const data = impact.data;
  const reopening = (data?.uses ?? []).filter((u) => !u.writtenOff);
  const writtenOff = (data?.uses ?? []).filter((u) => u.writtenOff).length;
  const reopened = reopening.reduce((s, u) => roundMoney(s + u.amount), 0);

  const close = () => {
    sent.current = false;
    setOpen(false);
  };
  const confirm = () => {
    if (sent.current || !data) return;
    sent.current = true;
    bounce.mutate(
      { advanceId: advance.id },
      {
        onSuccess: (result) => {
          const n = result.reopenedInvoiceCount; // what the bounce did, never the earlier read
          toast({
            title: `Check marked bounced.${n > 0 ? ` ${n} ${plural(n, "invoice", "invoices")} reopened.` : ""}`,
            ...(result.paidBack && {
              description: paidBackDoneCopy(fmt(result.paidBack.amount), result.paidBack.invoice),
            }),
            variant: "success",
          });
          close();
        },
        onError: (err) => {
          sent.current = false;
          // The one code the bounce endpoint throws (409): fixed words. Anything else: the house copy.
          const code = (err as { response?: { data?: { code?: unknown } } })?.response?.data?.code;
          ownedErrorToast(toast, err, () => ({
            title: "Couldn't mark the check bounced",
            description:
              code === API_ERROR_CODES.ADVANCE_REVERSED
                ? "This check is already marked bounced."
                : genericToastCopy(err),
            variant: "error",
          }));
        },
      },
    );
  };

  return (
    <>
      <WriteButton
        size="sm"
        variant="danger-outline"
        className="mt-2"
        aria-label={`Mark check${ref} bounced, ${fmt(Number(advance.amount))} credit of ${fmtDate(advance.createdAt)}`}
        onClick={() => setOpen(true)}
      >
        Mark check bounced
      </WriteButton>
      <Modal
        open={open}
        onClose={close}
        title="Mark this check as bounced?"
        footer={
          <>
            <Button variant="secondary" autoFocus onClick={close} disabled={bounce.isPending}>
              Cancel
            </Button>
            <WriteButton
              variant="danger"
              loading={bounce.isPending}
              disabled={!data}
              onClick={confirm}
            >
              Mark bounced
            </WriteButton>
          </>
        }
      >
        {impact.isError ? (
          <div className="space-y-2 text-sm text-navy/80">
            <p>Couldn&apos;t read what this would change. Nothing was changed.</p>
            <Button size="sm" variant="secondary" onClick={() => impact.refetch()}>
              Try again
            </Button>
          </div>
        ) : !data ? (
          <p className="text-sm text-navy/70">Checking what this would change…</p>
        ) : (
          <div className="space-y-2 text-sm text-navy/80">
            <p>
              The {fmt(data.credit)} credit from check{ref} ({fmtDate(advance.createdAt)}) will be
              removed.
            </p>
            {reopening.length > 0 && (
              <p>
                {fmt(reopened)} already applied to{" "}
                {reopening.map((u) => u.invoiceNumber ?? "an invoice").join(", ")} will show as owed
                again.
              </p>
            )}
            {data.paidOut ? (
              <p>{paidBackCreditCopy(fmt(data.paidOut), data.paidOutBillable)}</p>
            ) : null}
            {writtenOff > 0 && (
              <p>
                {writtenOff} written-off {plural(writtenOff, "invoice stays", "invoices stay")} as{" "}
                {plural(writtenOff, "it is", "they are")}.
              </p>
            )}
            <p>
              This can&apos;t be undone. If the check clears later, record it again as a new advance
              payment. To charge a returned-check fee, add it to an invoice.
            </p>
          </div>
        )}
      </Modal>
    </>
  );
}
