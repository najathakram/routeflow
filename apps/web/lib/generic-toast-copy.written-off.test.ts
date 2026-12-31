import { genericToastCopy } from "./generic-toast-copy";
import { API_ERROR_CODES } from "@routeflow/types";

/**
 * W-1797 PR-2 (test 24): INVOICE_WRITTEN_OFF_LOCKED has fixed copy per door (owner box 2: the table's sentences word for
 * word), built from the body's `door` and `invoiceNumber`, never its `message`. Master: the generic 409 fallback (the RED).
 */
const refusal = (data: Record<string, unknown>) =>
  Object.assign(new Error("Request failed"), { response: { status: 409, data } });
const locked = (door: string | undefined, invoiceNumber: string | undefined) =>
  refusal({
    code: API_ERROR_CODES.INVOICE_WRITTEN_OFF_LOCKED,
    message: "RAW",
    door,
    invoiceNumber,
  });

const TABLE: Array<[string, string]> = [
  ["invoice-void", "Invoice INV-1042 was written off, so it can't be voided."],
  [
    "payment-void",
    "This payment is on invoice INV-1042, which was written off, so it can't be voided. The payment stays as recorded.",
  ],
  [
    "payment-delete",
    "This payment is on invoice INV-1042, which was written off, so it can't be removed. The payment stays as recorded.",
  ],
  ["payment-edit", "Invoice INV-1042 was written off, so its payments can't be changed."],
  [
    "bounce",
    "Invoice INV-1042 was written off, so this check can't be marked bounced here. It stays recorded as received.",
  ],
  ["bounce-fee", "Invoice INV-1042 was written off, so a bank fee can't be added to it."],
  [
    "remove-credit",
    "Invoice INV-1042 was written off, so its credit stays on it and can't be removed.",
  ],
  [
    "credit-note-void",
    "This credit paid invoice INV-1042, which was written off, so the credit memo can't be voided.",
  ],
  [
    "order-cancel",
    "Invoice INV-1042 was written off, so this order can't be cancelled. Add anything missed on a new order.",
  ],
  [
    "reopen-stop",
    "Invoice INV-1042 for this stop was written off, so the stop can't be reopened. Add anything missed on a new order.",
  ],
  [
    "counter-void",
    "Sale INV-1042 was written off, so it can't be voided. Ring up anything new as a new sale.",
  ],
  [
    "return-cancel",
    "This return's credit paid invoice INV-1042, which was written off, so the return can't be cancelled.",
  ],
  ["unvoid", "Invoice INV-1042 was written off before it was voided, so it can't be restored."],
  [
    "order-edit",
    "Invoice INV-1042 was written off, so this order is closed. Add anything missed on a new order.",
  ],
];

describe("genericToastCopy: INVOICE_WRITTEN_OFF_LOCKED (W-1797)", () => {
  it.each(TABLE)("%s shows that door's sentence, then the way out", (door, sentence) => {
    const next =
      door === "unvoid" ? "" : " To change that, take the write-off back on the invoice first.";
    expect(genericToastCopy(locked(door, "INV-1042"))).toBe(sentence + next);
  });

  it("covers every door the server can name (14)", () => {
    expect(TABLE).toHaveLength(14);
  });

  it("an unknown door or a missing invoice number gets the generic written-off sentence, never the body's text", () => {
    const generic =
      "This invoice was written off, so it can't be changed. To change that, take the write-off back on the invoice first.";
    expect(genericToastCopy(locked("brand-new-door", "INV-1042"))).toBe(generic);
    expect(genericToastCopy(locked("bounce", undefined))).toBe(generic);
    expect(genericToastCopy(locked(undefined, undefined))).toBe(generic);
  });

  it("no sentence says Reinstate, yet or record a return", () => {
    for (const [, s] of TABLE) expect(s).not.toMatch(/reinstate|\byet\b|record a return/i);
  });
});
