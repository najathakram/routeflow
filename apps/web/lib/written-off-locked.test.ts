import { writtenOffGrowAsk } from "./written-off-locked";
import { API_ERROR_CODES } from "@routeflow/types";

/** W-1797: the caller rounds (roundMoney); packages/types only formats. */
const locked = (data: Record<string, unknown>) =>
  Object.assign(new Error("x"), {
    response: {
      status: 409,
      data: { code: API_ERROR_CODES.INVOICE_WRITTEN_OFF_LOCKED, invoiceNumber: "INV-1", ...data },
    },
  });

describe("writtenOffGrowAsk", () => {
  it("rounds the amount before it is formatted", () => {
    expect(writtenOffGrowAsk(locked({ door: "bounce", amount: 40.005 }))).toBe(
      "Invoice INV-1 is written off, so the 40.01 goes onto its write-off. The customer will not owe it again.",
    );
  });
  it("is null for another door, no amount, or a non-number amount", () => {
    expect(writtenOffGrowAsk(locked({ door: "payment-edit", amount: 40 }))).toBeNull();
    expect(writtenOffGrowAsk(locked({ door: "bounce" }))).toBeNull();
    expect(writtenOffGrowAsk(locked({ door: "bounce", amount: "40" }))).toBeNull();
  });
});
