import { INVOICE_STATUS_BUYER_LABEL, INVOICE_STATUS_LABEL } from "@routeflow/types";
import { buyerInvoicePill, staffInvoicePill } from "../lib/invoice-status-pill";

/**
 * W-1470 PR-2 (S-10, AC11): the mobile invoice pill reads the ONE shared status table. Staff get the shared staff word
 * and tone; a buyer keeps today's buyer-list words ("Unpaid" for Sent and Viewed, Q3), and the buyer detail now agrees
 * with the buyer list (Overdue was grey on the detail, red on the list).
 */
const STATUSES = [
  "DRAFT",
  "SENT",
  "VIEWED",
  "PARTIAL",
  "PAID",
  "OVERDUE",
  "VOID",
  "WRITTEN_OFF",
] as const;

describe("staffInvoicePill (S-10)", () => {
  it("VIEWED is brand and says Viewed [master: grey VIEWED on the operator detail]", () => {
    expect(staffInvoicePill("VIEWED")).toEqual({ variant: "brand", label: "Viewed" });
  });

  it("WRITTEN_OFF says Written off [master: the raw enum word]", () => {
    expect(staffInvoicePill("WRITTEN_OFF")).toEqual({ variant: "gray", label: "Written off" });
  });

  it("the staff word is the shared staff word for every status", () => {
    for (const s of STATUSES)
      expect({ s, label: staffInvoicePill(s).label }).toEqual({
        s,
        label: INVOICE_STATUS_LABEL[s],
      });
  });

  it("tones map to the iOS pill: info brand, warning orange, danger red, success green, the rest grey", () => {
    expect(STATUSES.map((s) => [s, staffInvoicePill(s).variant])).toEqual([
      ["DRAFT", "gray"],
      ["SENT", "brand"],
      ["VIEWED", "brand"],
      ["PARTIAL", "orange"],
      ["PAID", "green"],
      ["OVERDUE", "red"],
      ["VOID", "gray"],
      ["WRITTEN_OFF", "gray"],
    ]);
  });

  it("the server's overdue flag reads red Overdue (the operator list rule)", () => {
    expect(staffInvoicePill("SENT", true)).toEqual({ variant: "red", label: "Overdue" });
    expect(staffInvoicePill("PARTIAL", true)).toEqual({ variant: "red", label: "Overdue" });
  });

  it("the detail payload's isOverdue flag decides the pill, and false or absent leaves the stored status (R-517 M3)", () => {
    const detail = (status: string, isOverdue?: boolean) => staffInvoicePill(status, isOverdue);
    expect(detail("SENT", true).label).toBe("Overdue");
    expect(detail("PARTIAL", true).label).toBe("Overdue");
    expect(detail("SENT", false)).toEqual({ variant: "brand", label: "Sent" });
    expect(detail("PARTIAL")).toEqual({ variant: "orange", label: "Partial" });
  });

  it("a status this build does not know shows as given, grey", () => {
    expect(staffInvoicePill("SOMETHING_NEW")).toEqual({ variant: "gray", label: "SOMETHING_NEW" });
  });
});

describe("buyerInvoicePill (AC11, Q3)", () => {
  it("Sent and Viewed keep the buyer list's orange Unpaid", () => {
    expect(buyerInvoicePill("SENT")).toEqual({ variant: "orange", label: "Unpaid" });
    expect(buyerInvoicePill("VIEWED")).toEqual({ variant: "orange", label: "Unpaid" });
  });

  it("the buyer list's words are unchanged for every status", () => {
    expect(STATUSES.map((s) => [s, buyerInvoicePill(s)])).toEqual([
      ["DRAFT", { variant: "gray", label: "Draft" }],
      ["SENT", { variant: "orange", label: "Unpaid" }],
      ["VIEWED", { variant: "orange", label: "Unpaid" }],
      ["PARTIAL", { variant: "orange", label: "Partial" }],
      ["PAID", { variant: "green", label: "Paid" }],
      ["OVERDUE", { variant: "red", label: "Overdue" }],
      ["VOID", { variant: "gray", label: "Void" }],
      ["WRITTEN_OFF", { variant: "gray", label: "Written Off" }],
    ]);
  });

  it("a buyer never reads a raw enum word: Draft and Written Off are the buyer labels (R-517 L2)", () => {
    expect(buyerInvoicePill("DRAFT").label).toBe(INVOICE_STATUS_BUYER_LABEL.DRAFT);
    expect(buyerInvoicePill("WRITTEN_OFF").label).toBe(INVOICE_STATUS_BUYER_LABEL.WRITTEN_OFF);
    for (const s of STATUSES) expect(buyerInvoicePill(s).label).not.toMatch(/_|^[A-Z]+$/);
  });

  it("an overdue invoice is red Overdue on the buyer detail too [master: grey]", () => {
    expect(buyerInvoicePill("SENT", true)).toEqual({ variant: "red", label: "Overdue" });
  });

  it("the overdue flag off leaves the stored status", () => {
    for (const s of STATUSES) expect(buyerInvoicePill(s, false)).toEqual(buyerInvoicePill(s));
  });
});
