import { STAFF_ALERT_KINDS, isStaffAlertKind } from "./staff-alert-kinds";
import {
  PAYMENT_REVIEW_CATEGORIES,
  isPaymentReviewCategory,
} from "../invoices/payment-review-categories";

/** SA-1316 kind pin and W-1491 category pin: the String columns accept only the listed keys. */
describe("StaffAlertDay kinds (SA-1316)", () => {
  it("lists exactly the due-date alert job key", () => {
    expect([...STAFF_ALERT_KINDS]).toEqual(["invoices.dueDateAlerts"]);
  });

  it("refuses an unknown, differently cased or non-string kind", () => {
    expect(isStaffAlertKind("invoices.dueDateAlerts")).toBe(true);
    for (const bad of ["invoices.markOverdue", "INVOICES.DUEDATEALERTS", "", null, undefined, 3]) {
      expect(isStaffAlertKind(bad)).toBe(false);
    }
  });
});

describe("PaymentReviewDismissal categories (W-1491 owner Q2 (a))", () => {
  it("lists the six review categories, in the workspace's tab order", () => {
    expect([...PAYMENT_REVIEW_CATEGORIES]).toEqual([
      "UNAPPLIED",
      "OVERPAID",
      "POSSIBLE_DUPLICATE",
      "STALE_DRAFT",
      "UNCLEARED_CHEQUE",
      "DISPUTED",
    ]);
  });

  it("refuses an unknown or lower-case category", () => {
    expect(isPaymentReviewCategory("POSSIBLE_DUPLICATE")).toBe(true);
    for (const bad of ["possible_duplicate", "DUPLICATE", "", {}, null]) {
      expect(isPaymentReviewCategory(bad)).toBe(false);
    }
  });
});
