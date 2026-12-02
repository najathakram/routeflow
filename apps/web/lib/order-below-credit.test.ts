import {
  ORDER_BELOW_CREDIT_GENERIC_COPY,
  orderBelowCreditCopy,
  orderBelowCreditHref,
  parseOrderEditBelowCredit,
} from "./order-below-credit";
import { codedToastCopy } from "./generic-toast-copy";

const RAW = "server text: Acme Cola has 4 already credited";
const body = {
  code: "ORDER_EDIT_BELOW_CREDIT",
  message: RAW,
  invoiceId: "inv-1",
  creditNoteId: "cn-1",
  invoiceItemId: "ii-1",
  orderItemId: "oi-1",
  productName: "Acme Cola",
  credited: { qty: 4, amount: 40 },
  next: { qty: 3, subtotal: 30 },
};
const e409 = (data: Record<string, unknown> = body) => ({ response: { status: 409, data } });

describe("REG-B1595 C4: the below-credit refusal on the order screen (web copy)", () => {
  it("reads the line, the floor and the credit note from the structured fields", () => {
    expect(parseOrderEditBelowCredit(e409())).toEqual({
      invoiceId: "inv-1",
      creditNoteId: "cn-1",
      productName: "Acme Cola",
      floorQty: 4,
      uncited: false,
    });
  });
  it("is null for other codes, statuses and non-errors", () => {
    expect(parseOrderEditBelowCredit(e409({ code: "ORDER_EDIT_WOULD_OVERPAY" }))).toBeNull();
    expect(parseOrderEditBelowCredit({ response: { status: 400, data: body } })).toBeNull();
    expect(parseOrderEditBelowCredit(null)).toBeNull();
    expect(parseOrderEditBelowCredit(new Error("x"))).toBeNull();
  });
  it("names the line and the lowest it can go, never the server text", () => {
    const text = orderBelowCreditCopy(parseOrderEditBelowCredit(e409())!);
    expect(text).toContain("Acme Cola");
    expect(text).toContain("below 4");
    expect(text).toMatch(/void the credit note/i);
    expect(text).not.toContain("server text");
  });
  it("a credit note citing no line gets its own copy, with no line or figure", () => {
    const info = parseOrderEditBelowCredit(
      e409({ code: "ORDER_EDIT_BELOW_CREDIT", message: RAW, invoiceId: "inv-1", uncited: true }),
    )!;
    expect(info.uncited).toBe(true);
    const text = orderBelowCreditCopy(info);
    expect(text).toMatch(/isn't tied to a line/);
    expect(text).not.toMatch(/\d/);
  });
  it("the button opens the credit note; with no credit note id, the invoice; with neither, nothing", () => {
    const info = parseOrderEditBelowCredit(e409())!;
    expect(orderBelowCreditHref(info)).toBe("/credit-notes/cn-1");
    expect(orderBelowCreditHref({ ...info, creditNoteId: null })).toBe("/invoices/inv-1");
    expect(orderBelowCreditHref({ ...info, creditNoteId: null, invoiceId: null })).toBeNull();
  });
  it("is mapped in the central coded-error copy and never shows server text", () => {
    expect(codedToastCopy(e409())).toBe(ORDER_BELOW_CREDIT_GENERIC_COPY);
    expect(ORDER_BELOW_CREDIT_GENERIC_COPY).not.toContain("server text");
  });
});
