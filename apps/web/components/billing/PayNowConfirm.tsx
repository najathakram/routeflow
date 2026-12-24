"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { API_ERROR_CODES, type SelfPayView } from "@routeflow/types";
import { checkoutPickConfirmCopy } from "@routeflow/types/plan-pick-copy";
import { Modal, Button } from "@routeflow/ui/web";
import { DIALOG_FIT, DIALOG_FOOTER_BUTTON } from "@/components/dialog-mobile-fit";
import { apiErrorCodeOf, isMappedCheckoutError, useCreateCheckout } from "@/lib/api/billing";
import { checkoutErrorCopy } from "@/lib/checkout-error-copy";
import { guardCounterLeave } from "@/lib/counter-cart-signal";
import { checkoutShownOf, formatChargeDate } from "@/lib/payment-due";
import { ASK_ADMIN_TO_PAY, billingMoney } from "@/lib/subscription-banner-state";
import { useTenantTimeZoneQuery } from "@/lib/tenant-timezone";

/** The labels W2's confirm uses (fix 1 S1: one confirm copy for both checkout entries). */
const BLANK = { planName: "", checkoutLines: [], total: "", firstChargeDay: "" };
const SHARED = checkoutPickConfirmCopy(BLANK);

/** AUTOPAY-1 W1 (owner-revisable copy). Every figure on this sheet is a server field, printed as sent. */
export const PAY_NOW_COPY = {
  title: "Pay now",
  confirm: SHARED.confirm,
  cancel: SHARED.dismiss,
  note: SHARED.note,
} as const;

/**
 * AUTOPAY-1 W1 (items 4-6), fix 1 S1-S3: the confirm behind every Pay now, in W2's words (`checkoutPickConfirmCopy`). It
 * prints only the lines the session bills (`selfPay.checkoutLines`, never `addons`), the month's total when there is more
 * than one, and the part-month sentence with the first full month's day in the business's zone. Continue stays off until
 * the lines, the total and the day are all there. The click posts those same terms (`checkoutShownOf`, the lines copied),
 * so terms that moved since the read are a 409 the server refuses; the sheet then re-reads. Staff get the ask line and no
 * button.
 */
export function PayNowConfirm({
  open,
  onClose,
  selfPay,
  isAdmin,
}: {
  open: boolean;
  onClose: () => void;
  selfPay: SelfPayView;
  isAdmin: boolean;
}) {
  const qc = useQueryClient();
  const checkout = useCreateCheckout();
  // the business's zone, never the browser's (UTC if the zone can't be read)
  const tz = useTenantTimeZoneQuery(open);
  const zone = tz.zone ?? (tz.isError ? "UTC" : null);
  const firstDay =
    selfPay.firstFullChargeAt && zone ? formatChargeDate(selfPay.firstFullChargeAt, zone) : null;

  // S2: W2's ready rule; until the server's lines arrive a placeholder shows and Continue stays off
  const lines = selfPay.checkoutLines?.length ? selfPay.checkoutLines : null;
  // W-2917 P3: a card added in the trial, whatever the reason names (an invited Lite business says `lite_payment_due`).
  // `chargesToday` is the server's; a `trial_active` offer without it keeps Continue off.
  const inTrial = selfPay.reason === "trial_active" || selfPay.chargesToday != null;
  const today = selfPay.chargesToday;
  const ready =
    (!inTrial || today != null) &&
    lines != null &&
    selfPay.checkoutTotal != null &&
    firstDay != null;
  const copy = checkoutPickConfirmCopy({
    planName: selfPay.planName ?? "",
    checkoutLines: (lines ?? [{ name: selfPay.planName ?? "", quantity: 1, monthly: null }]).map(
      (l: { name: string; quantity: number; monthly: number | null }) => ({
        name: l.name,
        quantity: l.quantity,
        monthly: l.monthly != null ? billingMoney(l.monthly) : "…",
      }),
    ),
    total: selfPay.checkoutTotal != null ? billingMoney(selfPay.checkoutTotal) : "…",
    firstChargeDay: firstDay ?? "…",
    ...(inTrial && {
      trial: {
        today: today
          ? { amount: billingMoney(today), month: selfPay.chargesTodayFor ?? "this month" }
          : null,
      },
    }),
  });
  const words = inTrial ? copy : { ...PAY_NOW_COPY, dismiss: PAY_NOW_COPY.cancel };

  // A refusal the hook keeps out of the global toast (isMappedCheckoutError) is said here, or the click fails in silence.
  const [refusal, setRefusal] = React.useState<string | null>(null);

  const pay = () => {
    setRefusal(null);
    const go = () =>
      checkout.mutate(
        { shown: checkoutShownOf(selfPay) },
        {
          onSuccess: () => onClose(), // fix 1 S9: never left open behind Stripe's page
          onError: (err) => {
            // W1.4: the terms moved; re-read so this sheet shows the new figure (the toast says why)
            if (apiErrorCodeOf(err) === API_ERROR_CODES.PAYMENT_TERMS_CHANGED) {
              void qc.invalidateQueries({ queryKey: ["billing"] });
            }
            if (isMappedCheckoutError(err)) setRefusal(checkoutErrorCopy(err));
          },
        },
      );
    // W1.6: never leave a counter sale behind for Stripe's page
    if (guardCounterLeave(go)) return;
    go();
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={words.title}
      className={DIALOG_FIT}
      footer={
        isAdmin ? (
          <>
            <Button
              variant="secondary"
              className={DIALOG_FOOTER_BUTTON}
              onClick={onClose}
              disabled={checkout.isPending}
            >
              {words.dismiss}
            </Button>
            <Button
              className={DIALOG_FOOTER_BUTTON}
              onClick={pay}
              loading={checkout.isPending}
              disabled={!ready}
            >
              {words.confirm}
            </Button>
          </>
        ) : undefined
      }
    >
      <div className="space-y-3 text-sm text-navy/80" data-testid="pay-now-confirm">
        {copy.lines.map((line) => (
          <p key={line}>{line}</p>
        ))}
        {isAdmin ? <p>{PAY_NOW_COPY.note}</p> : <p>{ASK_ADMIN_TO_PAY}</p>}
        {refusal && (
          <p role="alert" className="text-red-700">
            {refusal}
          </p>
        )}
      </div>
    </Modal>
  );
}
