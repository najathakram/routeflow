"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { API_ERROR_CODES, type SelfPayView } from "@routeflow/types";
import { Modal, Button } from "@routeflow/ui/web";
import { DIALOG_FIT, DIALOG_FOOTER_BUTTON } from "@/components/dialog-mobile-fit";
import { apiErrorCodeOf, isMappedCheckoutError, useCreateCheckout } from "@/lib/api/billing";
import { checkoutErrorCopy } from "@/lib/checkout-error-copy";
import { guardCounterLeave } from "@/lib/counter-cart-signal";
import { checkoutShownOf, formatChargeDate } from "@/lib/payment-due";
import { ASK_ADMIN_TO_PAY, billingMoney } from "@/lib/subscription-banner-state";
import { useTenantTimeZoneQuery } from "@/lib/tenant-timezone";

/** AUTOPAY-1 W1 (owner-revisable copy). Every figure on this sheet is a server field, printed as sent. */
export const PAY_NOW_COPY = {
  title: "Pay now",
  confirm: "Continue to payment",
  cancel: "Not now",
  stripe: "You'll enter your card on Stripe's secure page.",
  included: "Included",
  firstCharge: (day: string) => `Your first full charge is on ${day}.`,
} as const;

const perMonth = (monthly: number) => `${billingMoney(monthly)}/month`;

/**
 * AUTOPAY-1 W1 (items 4-6): the confirm behind every Pay now. It prints only the server's terms (`selfPay`): the plan and
 * its monthly, each add-on line with its own monthly, and the first full charge day in the business's zone. No sum, no
 * proration, no figure the web works out. The click posts those same terms (`checkoutShownOf`), so a price that moved
 * since the read is a 409 the server refuses; the sheet then re-reads and shows the new figure. Staff get the ask line
 * and no button.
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
      title={PAY_NOW_COPY.title}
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
              {PAY_NOW_COPY.cancel}
            </Button>
            <Button className={DIALOG_FOOTER_BUTTON} onClick={pay} loading={checkout.isPending}>
              {PAY_NOW_COPY.confirm}
            </Button>
          </>
        ) : undefined
      }
    >
      <div className="space-y-3 text-sm text-navy/80" data-testid="pay-now-confirm">
        <ul className="space-y-1">
          <li data-testid="pay-now-plan" className="flex justify-between gap-3">
            <span className="font-medium text-navy">{selfPay.planName}</span>
            {selfPay.monthly != null && <span>{perMonth(selfPay.monthly)}</span>}
          </li>
          {selfPay.addons.map((a, i) => (
            <li key={i} data-testid="pay-now-addon" className="flex justify-between gap-3">
              <span>{a.name}</span>
              <span>{a.monthly != null ? perMonth(a.monthly) : PAY_NOW_COPY.included}</span>
            </li>
          ))}
        </ul>
        {firstDay && <p>{PAY_NOW_COPY.firstCharge(firstDay)}</p>}
        {isAdmin ? <p>{PAY_NOW_COPY.stripe}</p> : <p>{ASK_ADMIN_TO_PAY}</p>}
        {refusal && (
          <p role="alert" className="text-red-700">
            {refusal}
          </p>
        )}
      </div>
    </Modal>
  );
}
