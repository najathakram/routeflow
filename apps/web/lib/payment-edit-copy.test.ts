import { API_ERROR_CODES } from "@routeflow/types";
import { codedToastCopy, genericToastCopy } from "./generic-toast-copy";
import { payEditCopy } from "./payment-changed-copy";

/**
 * W-1933: every coded refusal the payment PATCH (edit save, row Void) can send has FIXED copy, chosen by code. The server's
 * `message` is never shown (the RAW text below must never reach a toast),.
 */
const RAW = "RAW server text row 42";
const refusal = (status: number, code: string) => ({
  message: "Request failed with status code " + status,
  response: { status, data: { code, message: RAW } },
});

const PATCH_CODES: Array<[number, string]> = [
  [409, API_ERROR_CODES.DAY_CLOSED_FOR_PAYMENT_DATE],
  [409, API_ERROR_CODES.COUNTER_SALE_DAY_CLOSED],
  [409, API_ERROR_CODES.INVOICE_CHANGED_CONCURRENTLY],
  [409, API_ERROR_CODES.INVOICE_WRITTEN_OFF_LOCKED],
  [409, API_ERROR_CODES.UNCONFIRMED_PAYMENT_SUPERSEDED],
  [409, API_ERROR_CODES.PAYMENT_BOUNCED_FINAL],
  [409, API_ERROR_CODES.PAYMENT_VOID_LOCKED],
  [409, API_ERROR_CODES.PAYMENT_REOPEN_ADVANCE_REVERSED],
  [409, API_ERROR_CODES.KEPT_CREDIT_AMOUNT_LOCKED],
  [409, API_ERROR_CODES.PAYMENT_VOID_EDIT_MIXED],
  [409, API_ERROR_CODES.VOID_REASON_REQUIRED],
  [409, API_ERROR_CODES.KEPT_CREDIT_UNRECONCILED],
  [409, API_ERROR_CODES.KEPT_CREDIT_TOO_WIDE],
  [400, API_ERROR_CODES.CHECK_REFERENCE_MISMATCH],
  [400, API_ERROR_CODES.RUN_ADVANCE_ALREADY_APPLIED],
  [409, API_ERROR_CODES.ADVANCE_BALANCE_CHANGED],
  [409, API_ERROR_CODES.WALLET_LOCK_BUSY],
  [503, API_ERROR_CODES.LOCK_UNAVAILABLE],
];

describe("payment PATCH refusals: fixed copy by code (W-1933)", () => {
  it.each(PATCH_CODES)("%s %s has fixed copy, never the server text", (status, code) => {
    const err = refusal(status, code);
    const copy = payEditCopy(err) ?? codedToastCopy(err);
    expect(copy).toEqual(expect.any(String));
    expect(copy).not.toContain("RAW");
    expect(genericToastCopy(err)).not.toContain("RAW");
  });

  it("the four payment-state refusals say fixed words that do not dead-end (R-3137/R-3138)", () => {
    const copy = (code: string) => codedToastCopy(refusal(409, code));
    expect(copy(API_ERROR_CODES.VOID_REASON_REQUIRED)).toBe(
      "This payment left credit, so it can't be voided from this screen yet.",
    );
    expect(copy(API_ERROR_CODES.KEPT_CREDIT_AMOUNT_LOCKED)).toBe(
      "This payment left credit, so its amount can't be changed here yet. Void it, then use Record again with the right amount.",
    );
    expect(copy(API_ERROR_CODES.PAYMENT_VOID_LOCKED)).toBe(
      "This payment was voided. Refresh the page.",
    );
    expect(copy(API_ERROR_CODES.PAYMENT_VOID_EDIT_MIXED)).toBe(
      "This payment changed while you were working. Refresh the page and try again.",
    );
  });
});
