/**
 * W-1474 R2 x W-1469 H-2: a payment edit that changes the check number, check date or bank is audited like any other
 * audited field (the H-2 edit diff reads PAYMENT_AUDIT_FIELDS).
 */
import { PAYMENT_AUDIT_FIELDS, paymentAuditSnapshot } from "./payment-audit";

describe("W-1474 R2: the check fields are audited", () => {
  it("PAYMENT_AUDIT_FIELDS lists checkNumber, checkDate and bankName", () => {
    expect(PAYMENT_AUDIT_FIELDS).toEqual(
      expect.arrayContaining(["checkNumber", "checkDate", "bankName"]),
    );
  });

  it("the snapshot carries them, a check date as its ISO string", () => {
    const snap = paymentAuditSnapshot({
      checkNumber: "1042",
      checkDate: new Date("2026-12-01T00:00:00.000Z"),
      bankName: "Acme Bank",
    });
    expect(snap).toMatchObject({
      checkNumber: "1042",
      checkDate: "2026-12-01T00:00:00.000Z",
      bankName: "Acme Bank",
    });
  });
});
