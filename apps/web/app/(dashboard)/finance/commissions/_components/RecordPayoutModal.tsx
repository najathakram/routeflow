"use client";

import * as React from "react";
import { Modal, Button, Select, Input, Textarea, useToast } from "@routeflow/ui/web";
import { MoneyInput } from "@/components/MoneyInput";
import { SELECTABLE_PAYMENT_METHODS, paymentMethodLabel } from "@/lib/payment-methods";
import { useQueryClient } from "@tanstack/react-query";
import { SavedTryNotice } from "@/components/SavedTryNotice";
import { apiClient } from "@/lib/api-client";
import {
  payoutKey,
  useRecordCommissionPayout,
  type CommissionStatementDetail,
} from "@/lib/api/sales-agents";
import {
  anotherOne,
  changedTry,
  forgetKey,
  keyIsOld,
  readSoon,
  useNoticeWait,
  type SavedTry,
} from "@/lib/create-key";
import { fmt } from "@/lib/formatting";
import { tenantTodayIso, useResyncOnZone, useTenantTimeZone } from "@/lib/tenant-timezone";

const oldPayout = (now: CommissionStatementDetail): SavedTry => {
  const paid = `${fmt(Number(now.paidAmount))} of ${fmt(Number(now.totalAmount))} is paid`;
  return { text: `An earlier payout wasn't confirmed. ${paid} on this statement.` };
};

/**
 * PR-D WP6 — record a payout against an APPROVED statement. Amount defaults to
 * the remaining balance (STORED totalAmount − paidAmount); an over-cap 400
 * carries the exact remaining in its message and surfaces via the global
 * mutation-error toast (providers.tsx), so nothing is re-derived here.
 */
export function RecordPayoutModal({
  open,
  onClose,
  statement,
}: {
  open: boolean;
  onClose: () => void;
  statement: CommissionStatementDetail;
}) {
  const { toast } = useToast();
  const recordPayout = useRecordCommissionPayout();
  const remaining = Number(statement.totalAmount) - Number(statement.paidAmount);

  const [amount, setAmount] = React.useState<number | null>(remaining);
  const [method, setMethod] = React.useState<string>(SELECTABLE_PAYMENT_METHODS[0]);
  const [reference, setReference] = React.useState("");
  const [notes, setNotes] = React.useState("");
  const zone = useTenantTimeZone(); // SA-943: the business's today, not the UTC day
  const [paidAt, setPaidAt] = React.useState(() => tenantTodayIso(zone));
  useResyncOnZone(zone, tenantTodayIso, paidAt, setPaidAt);
  const [firstTry, setFirstTry] = React.useState<SavedTry | null>(null);
  const { waiting, waitFor, pressed, unread } = useNoticeWait(open);

  // W-3715: a payout whose answer was lost over a day ago: its key no longer holds, so read what is paid and show it.
  const qc = useQueryClient();
  const readStatement = React.useCallback(
    (): Promise<CommissionStatementDetail> =>
      readSoon(apiClient.get(`/commission-statements/${statement.id}`)).then(({ data }) => {
        qc.setQueryData(["commission-statements", statement.id], data); // the page shows what was just read
        return data;
      }),
    [statement.id, qc],
  );
  const check = React.useCallback(async (): Promise<SavedTry | null> => {
    if (!keyIsOld(payoutKey(statement.id))) return null;
    const now = await readStatement().catch(() => null); // not read: the next check tries again
    if (!now) return null;
    forgetKey(payoutKey(statement.id));
    const notice = oldPayout(now);
    setFirstTry(notice);
    return notice;
  }, [statement.id, readStatement]);
  React.useEffect(() => {
    if (!open) return;
    void check();
    const timer = setInterval(check, 60_000);
    return () => clearInterval(timer);
  }, [open, check]);

  React.useEffect(() => {
    if (open) {
      setAmount(remaining);
      setMethod(SELECTABLE_PAYMENT_METHODS[0]);
      setReference("");
      setNotes("");
      setPaidAt(tenantTodayIso(zone));
      // W-3715: a notice closed before it could be read is shown once more. What is paid may have changed since, and the
      // form is filled in anew: without `read` the notice doesn't offer to save the earlier change.
      const was = unread.current;
      unread.current = null;
      setFirstTry(was && (was.link ? { ...was, read: false } : oldPayout(statement)));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const handleClose = () => {
    if (recordPayout.isPending) return;
    onClose();
  };

  const handleSubmit = async () => {
    if (amount == null || amount <= 0) return;
    if (keyIsOld(payoutKey(statement.id)) && (await waitFor(check()))) return; // open for over a day
    setFirstTry(null);
    recordPayout.mutate(
      {
        id: statement.id,
        amount,
        method,
        reference: reference || undefined,
        notes: notes || undefined,
        paidAt: paidAt || undefined,
      },
      {
        onSuccess: (payout) => {
          toast({
            title: payout.replayed ? "Payout was already recorded" : "Payout recorded",
            description: payout.replayed
              ? `Your first try saved ${fmt(Number(payout.amount))}. Nothing new was recorded now. To pay more, record another payout.`
              : undefined,
            variant: "success",
          });
          onClose();
        },
        onError: async (err) => {
          setFirstTry(
            await waitFor(
              changedTry(
                err,
                amount,
                () => ({
                  href: `/finance/commissions/${statement.id}`,
                  text: "Open the statement",
                }),
                async (id) =>
                  Number((await readStatement()).payouts.find((p) => p.id === id)?.amount),
              ),
            ),
          );
        },
        // Over-cap 400 carries the exact remaining in its message — the global
        // toast suffices; the statement flips to PAID at the cap server-side
        // and the hook's invalidation refreshes the page with that state.
      },
    );
  };

  // True only once the button is active again, and for an amount that is still left to pay.
  const more = !waiting && firstTry?.read && !!amount && amount <= remaining + 0.004;

  return (
    <Modal
      open={open}
      onClose={handleClose}
      title="Record payout"
      description={`Remaining balance: ${fmt(remaining)}`}
      footer={
        <>
          <Button variant="secondary" onClick={handleClose} disabled={recordPayout.isPending}>
            Cancel
          </Button>
          <Button
            onClick={(e) => {
              pressed.current = e.currentTarget;
              void handleSubmit();
            }}
            loading={recordPayout.isPending || waiting}
            disabled={amount == null || amount <= 0}
          >
            Record payout
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {firstTry && (
          <SavedTryNotice
            saved={{ ...firstTry, text: firstTry.text + (more ? anotherOne("Record payout") : "") }}
          />
        )}
        <div className="flex flex-col gap-1">
          <label className="text-sm font-medium text-navy" htmlFor="payout-amount">
            Amount
          </label>
          <MoneyInput id="payout-amount" value={amount} onChange={setAmount} />
        </div>
        <Select
          label="Method"
          value={method}
          onChange={(e) => setMethod(e.target.value)}
          options={SELECTABLE_PAYMENT_METHODS.map((m) => ({
            value: m,
            label: paymentMethodLabel(m),
          }))}
        />
        <Input
          label="Reference (optional)"
          value={reference}
          onChange={(e) => setReference(e.target.value)}
          placeholder="Check #, transfer id, …"
        />
        <Textarea
          label="Notes (optional)"
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          rows={3}
        />
        <div className="flex flex-col gap-1">
          <label className="text-sm font-medium text-navy" htmlFor="payout-paid-at">
            Paid on
          </label>
          <input
            id="payout-paid-at"
            type="date"
            value={paidAt}
            onChange={(e) => setPaidAt(e.target.value)}
            className="h-10 w-full rounded border border-surface-border bg-white px-3 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
        </div>
      </div>
    </Modal>
  );
}
