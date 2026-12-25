import { ServiceUnavailableException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";

/** W-3000: the payment service can't be asked (no key, a timeout, no connection). Never "check what you entered". */
export const paymentServiceUnreachable = (cause?: unknown) =>
  new ServiceUnavailableException(
    {
      code: API_ERROR_CODES.PAYMENT_SERVICE_UNREACHABLE,
      message: "We can't reach the payment service. Try again in a few minutes.",
    },
    { cause }, // Stripe's own error, for the error report (a connection failure is not logged)
  );

/** A Stripe SDK failure to reach Stripe (timeouts are connection errors). Card and input errors keep their own words. */
export const asPaymentServiceError = (err: unknown): unknown =>
  /^Stripe(Connection|API)Error$/.test((err as { type?: string } | null)?.type ?? "")
    ? paymentServiceUnreachable(err)
    : err;
