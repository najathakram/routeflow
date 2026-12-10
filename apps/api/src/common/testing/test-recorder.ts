import type { PaymentRecorder } from "../../invoices/payment-row-writer";

/**
 * W-1503 K2a: the recorder a spec passes to a payment entry that now requires `by`. One named value, so an assertion
 * that wants the recorder can name it (never `expect.anything()`).
 */
export const TEST_RECORDER: PaymentRecorder = { via: "STAFF", userId: "test-recorder-user" };

/** A copy of the test recorder with some fields changed (a driver, a till, an import, a support admin). */
export const testRecorder = (over: Partial<PaymentRecorder> = {}): PaymentRecorder =>
  ({ ...TEST_RECORDER, ...over }) as PaymentRecorder;
