import { describeCancelImpact, type CancelImpactLike } from "./cancel-impact";

/**
 * W-1797 PR-2 (test 21): the server answers a cancel preview for an order with a WRITTEN_OFF invoice with
 * `canCancel: false`, no blocking payments and `writtenOff { invoiceNumber, message }`. The screen shows the order-cancel
 * sentence, built from the number (fixed copy, never the body's `message`), no consequence lines and no confirm button.
 * Master: the fallback "This order can't be cancelled right now." (the RED).
 */
const writtenOff: CancelImpactLike = {
  invoicesToVoid: [],
  creditsToRestore: [],
  advanceToRestore: 0,
  blockingPayments: [],
  canCancel: false,
  writtenOff: { invoiceNumber: "INV-1042", message: "RAW SERVER TEXT" },
};

describe("describeCancelImpact: a written-off invoice (W-1797)", () => {
  it("renders the order-cancel sentence naming the invoice, no lines, no confirm label", () => {
    expect(describeCancelImpact(writtenOff)).toEqual({
      title: "Can't cancel",
      lines: [],
      blockedReason:
        "Invoice INV-1042 was written off, so this order can't be cancelled. Add anything missed on a new order. To change that, take the write-off back on the invoice first.",
      confirmLabel: null,
    });
  });

  it("never shows the server's raw message", () => {
    expect(describeCancelImpact(writtenOff).blockedReason).not.toContain("RAW SERVER TEXT");
  });

  it("an old server (no writtenOff) keeps the honest fallback", () => {
    const { writtenOff: _drop, ...old } = writtenOff;
    expect(describeCancelImpact(old).blockedReason).toBe(
      "This order can't be cancelled right now.",
    );
  });
});
