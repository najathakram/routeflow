import * as React from "react";
import { API_ERROR_CODES } from "@routeflow/types";
import { CODED_COPY } from "./generic-toast-copy";

/**
 * B1659 (lens-0845): Send on the invoice page, refused because the invoice no longer matches its order (409
 * ORDER_INVOICES_NEED_REVIEW). The page words this itself, in fixed copy and never the server message, and the app-wide toast
 * ("Open the invoice and update it from the order", false on this very page) stays quiet via `meta.localErrorToast`. Every
 * other error keeps the generic toast.
 */
export const isSendOutOfStep = (err: unknown): boolean =>
  (err as { response?: { data?: { code?: unknown } } } | null)?.response?.data?.code ===
  API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW;

/**
 * W-2549: every send refusal the invoice page words itself (the out-of-step toast, the "Email isn't set up" toast, the
 * send-failed modal). The page's send hooks opt the app-wide toast out for exactly these.
 */
export const invoicePageExplainsSendError = (err: unknown): boolean => {
  if (isSendOutOfStep(err)) return true;
  const code = (err as { response?: { data?: { code?: unknown } } } | null)?.response?.data?.code;
  return (
    code === API_ERROR_CODES.EMAIL_NOT_CONFIGURED || code === API_ERROR_CODES.EMAIL_SEND_FAILED
  );
};

/**
 * The page's claim holds only while it is mounted: React Query skips an unmounted page's `onError`, so the app-wide toast
 * must speak then. The ref is read when the error arrives, not when the send starts.
 */
export function useSendErrorClaim() {
  const mounted = React.useRef(true);
  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return (err: unknown): boolean => mounted.current && invoicePageExplainsSendError(err);
}

/**
 * W-2549: the send-failed modal, in fixed words (the server sentence embeds the raw transport error). `alreadySent`: a
 * failed "Email again" writes nothing, so the invoice stays sent: the title must not say otherwise, and the modal has
 * nothing to mark as sent.
 */
export const sendFailedCopy = (isAdmin: boolean, alreadySent: boolean) => ({
  kind: "send-failed" as const,
  alreadySent,
  title: alreadySent ? "Email failed" : "Email failed — invoice not sent",
  description: `${
    isAdmin
      ? CODED_COPY[API_ERROR_CODES.EMAIL_SEND_FAILED]
      : "The email couldn't be sent. Ask an account admin to check the email settings."
  } Also check that the customer's email address is right. You can also print or download the invoice${alreadySent ? "" : ", then mark it as sent"}.`,
});

export const SEND_OUT_OF_STEP_TOAST = {
  title: "This invoice can't be sent yet",
  description: "It doesn't match its order. Update it from the order, then send it again.",
  variant: "error",
} as const;

/** The one request the toast's action makes of the invoice page's update-from-order mount: open the sheet, in place. */
export const OPEN_UPDATE_FROM_ORDER_EVENT = "routeflow:open-update-from-order";

/**
 * lens-0845 (a): the refused Send's toast plus its one control. "Update from order" opens C2a's sheet on this page, so it
 * never navigates and never says "Open the invoice" (the clerk is already on it).
 */
export const sendOutOfStepToast = () => ({
  ...SEND_OUT_OF_STEP_TOAST,
  action: {
    label: "Update from order",
    onClick: () => window.dispatchEvent(new Event(OPEN_UPDATE_FROM_ORDER_EVENT)),
  },
});
