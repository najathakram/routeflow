import { INVOICE_EDIT_BLOCK_REASONS, LINE_LOCKED_COPY, LINE_STATUS_COPY } from "@routeflow/types";
import {
  INVOICE_EDIT_REFUSAL_COPY,
  INVOICE_LOCKED_BY_CREDIT,
  invoiceEditHint,
  invoiceEditRefusalCopy,
  invoiceLockedCopy,
  reviewRefusal,
} from "./invoice-edit-refusal-copy";

describe("invoice edit refusal copy (IF-2.13)", () => {
  it("every InvoiceEditBlockReason has copy", () => {
    for (const r of INVOICE_EDIT_BLOCK_REASONS) {
      expect(INVOICE_EDIT_REFUSAL_COPY[r]).toMatch(/\S/);
    }
    expect(Object.keys(INVOICE_EDIT_REFUSAL_COPY).sort()).toEqual(
      [...INVOICE_EDIT_BLOCK_REASONS].sort(),
    );
  });
  it("W-2635: the credited sum and the draft have their own sentence, neither names a button", () => {
    const sum = "This invoice can't go below the $90.00 already credited on it.";
    expect(invoiceEditRefusalCopy("CREDIT", { creditedTotal: 90 })).toBe(sum);
    expect(reviewRefusal("CREDIT", { creditedTotal: 90 }).sentence).toBe(sum);
    expect(reviewRefusal("ORDER_EDIT_BELOW_CREDIT", { creditedTotal: 90 }).sentence).toBe(sum);
    expect(invoiceEditRefusalCopy("CREDIT", { draft: true })).toBe(
      "A credit memo or return already covers this draft invoice, so these amounts can't go lower. Void the credit memo or cancel the return first, or leave the amounts as they are.",
    );
  });
  it("a memo tied to no line is not said to cover this line (W-2635)", () => {
    expect(reviewRefusal("ORDER_EDIT_BELOW_CREDIT", { uncited: true }).sentence).toMatch(
      /isn't tied to a line/,
    );
  });
  it("an unknown reason gets the safe sentence", () => {
    expect(invoiceEditRefusalCopy("SOMETHING_NEW")).toBe(
      "This invoice can't be changed right now.",
    );
  });

  it("W-1722: CREDIT on a whole-invoice lock says the invoice, on a one-line refusal says that part", () => {
    expect(INVOICE_LOCKED_BY_CREDIT).toBe(
      "A credit memo or return covers this invoice, so it can't be changed.",
    );
    expect(invoiceLockedCopy("CREDIT")).toBe(INVOICE_LOCKED_BY_CREDIT);
    expect(invoiceEditHint("CREDIT", "PAID")).toBe(INVOICE_LOCKED_BY_CREDIT); // the saved page's disabled Edit
    expect(invoiceEditRefusalCopy("CREDIT")).toBe(
      "A credit memo or return covers part of this invoice, so it can go up, not down. To take more back, give a credit memo.",
    );
    expect(invoiceLockedCopy("PAID")).toBe(INVOICE_EDIT_REFUSAL_COPY.PAID); // only CREDIT differs
  });

  it("W-2602: the last line off a paid sale is named as that, not as a payment too big", () => {
    expect(reviewRefusal("ORDER_EDIT_EMPTIES_INVOICE", { paid: 10 })).toMatchObject({
      sentence: expect.stringMatching(/^This is the invoice's last line\. Give a credit memo/),
      door: "memo",
    });
  });
});

describe("W-3151 fewer single pieces while the customer keeps the goods", () => {
  it("says what saves, never remove-and-add", () => {
    const out = reviewRefusal("UNIT_AWARE_LINE", { reason: "UNIT_TO_PIECES" });
    expect(out).toEqual({ sentence: expect.stringContaining("Back on the shelf"), door: "back" });
    expect(out.sentence).not.toMatch(/remove|add/i);
  });
  it("names both counts, and the shelf choice only when the question is on screen", () => {
    const extra = { reason: "UNIT_TO_PIECES", delivered: 24, billed: 18, lineId: "oi-1" };
    const said = (cuts: { orderItemId: string }[]) =>
      reviewRefusal("UNIT_AWARE_LINE", { ...extra, cuts }).sentence;
    const counts = "The customer has 24 pieces and this bills 18.";
    expect(said([{ orderItemId: "oi-2" }])).toBe(`${counts} Bill all 24, or keep the unit.`);
    expect(said([{ orderItemId: "oi-1" }])).toBe(
      `${counts} Choose "Back on the shelf", bill all 24, or keep the unit.`,
    );
  });
});

describe("W-3624: a refusal says the true reason and a step that exists", () => {
  it("no refusal sentence promises a later update", () => {
    const all = [LINE_LOCKED_COPY, LINE_STATUS_COPY, INVOICE_EDIT_REFUSAL_COPY];
    expect(all.flatMap((t) => Object.values(t)).join("\n")).not.toMatch(
      /next update|landing with|for now/i,
    );
  });

  it("a cancelled order opens with Reopen, as its button does", () => {
    expect(LINE_STATUS_COPY.CANCELLED).toBe(
      "This order is cancelled. Reopen this order to change its items.",
    );
  });

  it.each([
    ["no order", undefined, "This invoice is void. Restore it first, then edit it."],
    ["a live order", "CONFIRMED", "This invoice is void. Restore it first, then edit it."],
    [
      "a cancelled order",
      "CANCELLED",
      "This invoice is void and its order is cancelled. Make a new invoice instead.",
    ],
  ])("a void invoice with %s", (_name, orderStatus, copy) => {
    expect(invoiceLockedCopy("VOID", orderStatus)).toBe(copy);
    expect(invoiceEditHint("VOID", "VOID", orderStatus)).toBe(copy);
  });
});
