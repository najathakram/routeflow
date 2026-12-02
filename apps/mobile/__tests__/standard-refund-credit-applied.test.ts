import { standardRefundSuccessMessage } from "../lib/standard-refund";

// SA-1553 r1 (W-1494, row 28; mobile mirrors web refundSuccessToast): a STANDARD return's store credit is applied to its own
// source invoice, and the toast says where it went in SA-C's words. Nothing applied keeps today's text.
describe("standardRefundSuccessMessage", () => {
  it("all applied: names the invoice and what it now owes", () => {
    expect(
      standardRefundSuccessMessage("CREDIT_NOTE", {
        refundAmount: 40,
        creditApplied: { invoiceNumber: "INV-7", applied: 40, balanceDue: 60, kept: 0 },
      }),
    ).toBe("Credit issued. Applied to invoice INV-7. It now owes $60.00.");
  });

  it("part applied: names what was applied and what was kept as credit", () => {
    expect(
      standardRefundSuccessMessage("CREDIT_NOTE", {
        refundAmount: 40,
        creditApplied: { invoiceNumber: "INV-7", applied: 30, balanceDue: 0, kept: 10 },
      }),
    ).toBe("Credit issued. $30.00 applied to invoice INV-7. $10.00 kept as credit.");
  });

  // W-1575 D (R-509): the kept figure is the server's (the note's remaining credit), never refund minus applied.
  it("REG-W1575-D the kept figure comes from the response, not from refundAmount - applied", () => {
    expect(
      standardRefundSuccessMessage("CREDIT_NOTE", {
        refundAmount: 60,
        creditApplied: { invoiceNumber: "INV-7", applied: 30, balanceDue: 0, kept: 10 },
      }),
    ).toBe("Credit issued. $30.00 applied to invoice INV-7. $10.00 kept as credit.");
    expect(
      standardRefundSuccessMessage("CREDIT_NOTE", {
        refundAmount: 60,
        creditApplied: { invoiceNumber: "INV-7", applied: 30, balanceDue: 20, kept: 0 },
      }),
    ).toBe("Credit issued. Applied to invoice INV-7. It now owes $20.00.");
  });

  it("nothing applied (paid, void or draft source, or the apply refused): today's text", () => {
    expect(
      standardRefundSuccessMessage("CREDIT_NOTE", { refundAmount: 40, creditApplied: null }),
    ).toBe("Store credit issued");
    expect(standardRefundSuccessMessage("CREDIT_NOTE", undefined)).toBe("Store credit issued");
  });

  it("a recorded refund keeps its own text", () => {
    expect(standardRefundSuccessMessage("EXTERNAL_REFUND", { refundAmount: 40 })).toBe(
      "Refund recorded",
    );
  });
});
