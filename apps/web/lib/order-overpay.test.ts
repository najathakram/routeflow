import {
  orderOverpayCopy,
  parseOrderEditBelowCredit,
  parseOrderEditWouldOverpay,
} from "./order-overpay";
import { codedToastCopy } from "./generic-toast-copy";

const RAW = "server text: invoice INV-1 paid 100 exceeds 80";
const body = {
  code: "ORDER_EDIT_WOULD_OVERPAY",
  message: RAW,
  invoiceId: "inv-1",
  paid: 100,
  projectedTotal: 80,
  excess: 20,
};
const e409 = (data: Record<string, unknown> = body) => ({ response: { status: 409, data } });

describe("parseOrderEditWouldOverpay", () => {
  it("reads the structured fields from the 409", () => {
    expect(parseOrderEditWouldOverpay(e409())).toEqual({
      invoiceId: "inv-1",
      paid: 100,
      projectedTotal: 80,
      excess: 20,
    });
  });
  it("is null for other codes, statuses and non-errors", () => {
    expect(parseOrderEditWouldOverpay(e409({ code: "OTHER" }))).toBeNull();
    expect(parseOrderEditWouldOverpay({ response: { status: 400, data: body } })).toBeNull();
    expect(parseOrderEditWouldOverpay(null)).toBeNull();
    expect(parseOrderEditWouldOverpay(new Error("x"))).toBeNull();
  });
  it("tolerates missing numbers (contract-first)", () => {
    expect(parseOrderEditWouldOverpay(e409({ code: "ORDER_EDIT_WOULD_OVERPAY" }))).toEqual({
      invoiceId: null,
      paid: null,
      projectedTotal: null,
      excess: null,
    });
  });
});

describe("orderOverpayCopy", () => {
  it("is fixed copy with the excess from the structured field, never the server text", () => {
    const text = orderOverpayCopy({ invoiceId: "i", paid: 100, projectedTotal: 80, excess: 20 });
    expect(text).toContain("$20.00");
    expect(text).not.toContain("server text");
  });
  it("falls back to numberless copy when the excess is absent", () => {
    const text = orderOverpayCopy({
      invoiceId: null,
      paid: null,
      projectedTotal: null,
      excess: null,
    });
    expect(text).not.toMatch(/\$/);
    expect(text).not.toMatch(/Record a return/);
  });
  it("offers Record a return only when the caller can record one", () => {
    const info = { invoiceId: "i", paid: 100, projectedTotal: 80, excess: 20 };
    expect(orderOverpayCopy(info)).not.toMatch(/return/i);
    expect(orderOverpayCopy(info, true)).toMatch(/Record a return/);
  });
  it("is mapped in the central coded-error copy and never shows server text", () => {
    const copy = codedToastCopy(e409());
    expect(copy).toBeTruthy();
    expect(copy).not.toContain("server text");
  });
});

describe("REG-B1626: the generic below-credit toast", () => {
  it("is true for any role and says credit memo", () => {
    expect(codedToastCopy(e409({ code: "ORDER_EDIT_BELOW_CREDIT", message: RAW }))).toBe(
      "A credit memo or return on this invoice doesn't allow this change. Change it back.",
    );
  });
  it("W-2635: a total below what was credited says the server's sum", () => {
    const d = { code: "ORDER_EDIT_BELOW_CREDIT", message: RAW, creditedTotal: 90 };
    const words = "This invoice can't go below the $90.00 already credited on it.";
    expect(codedToastCopy(e409(d))).toBe(words);
    expect(parseOrderEditBelowCredit(e409({ ...d, invoiceId: "inv-1" }))).toEqual({
      href: "/invoices/inv-1",
      copy: words,
    });
  });
});

describe("REG-B1595 C4: parseOrderEditBelowCredit (fixed copy and the link, never the server text)", () => {
  const below = (over: Record<string, unknown> = {}) =>
    e409({
      code: "ORDER_EDIT_BELOW_CREDIT",
      message: RAW,
      invoiceId: "inv-1",
      creditNoteId: "cn-1",
      productName: "Acme Cola",
      by: "qty",
      credited: { qty: 4, amount: 40 },
      ...over,
    });
  it("a quantity floor names the line and the lowest quantity, and links the credit note", () => {
    const got = parseOrderEditBelowCredit(below())!;
    expect(got.href).toBe("/credit-notes/cn-1");
    expect(got.copy).toMatch(/^Acme Cola can't go below 4: the credit memo .*void the credit memo/);
    expect(got.copy).not.toContain("server text");
  });
  it("a money floor says the money, not the quantity", () => {
    const { copy } = parseOrderEditBelowCredit(below({ by: "money" }))!;
    expect(copy).toContain("billed below $40.00");
    expect(copy).not.toContain("below 4:");
  });
  it("a removed line says removed, a swapped one says change product", () => {
    const gone = below({ by: "product", next: { qty: 0, subtotal: 0 } });
    expect(parseOrderEditBelowCredit(gone)!.copy).toMatch(/^Acme Cola can't be removed:/);
    const swap = below({ by: "product", next: { qty: 10, subtotal: 100 } });
    expect(parseOrderEditBelowCredit(swap)!.copy).toMatch(/can't change product:/);
  });
  it("REG-B1626: a staff cut of a credited line says it can't be lowered, not a quantity floor", () => {
    expect(parseOrderEditBelowCredit(below({ by: "lowered" }))!.copy).toBe(
      "Acme Cola already has a credit memo, so it can't be lowered here. To take more back, give another credit memo.",
    );
    expect(parseOrderEditBelowCredit(below({ by: "lowered", creditNoteId: null }))!.copy).toBe(
      "Acme Cola already has a return, so it can't be lowered here. To take more back, add another return. To lower the price, give a credit memo.",
    );
  });
  it("REG-W2601: a lowered line links the invoice, where the next memo is given, never the old memo", () => {
    expect(parseOrderEditBelowCredit(below({ by: "lowered" }))!.href).toBe("/invoices/inv-1");
  });
  // B1595 M2 (R-1781, T5): a unit or pack change on a cited line is refused, never converted
  it("a unit change says the unit cannot change, and links the credit note (or the invoice for a return)", () => {
    const cn = parseOrderEditBelowCredit(below({ by: "unit" }))!;
    expect(cn.href).toBe("/credit-notes/cn-1");
    expect(cn.copy).toMatch(/^Acme Cola's unit can't change: the credit memo already covers it\./);
    expect(cn.copy).not.toMatch(/go below|billed below/);
    const ret = parseOrderEditBelowCredit(below({ by: "unit", creditNoteId: null }))!;
    expect(ret.href).toBe("/invoices/inv-1");
    expect(ret.copy).toMatch(/^Acme Cola's unit can't change: the return already covers it\./);
  });
  it("a return-only floor says the return, never the credit note, and links the invoice", () => {
    const got = parseOrderEditBelowCredit(below({ creditNoteId: null }))!;
    expect(got.href).toBe("/invoices/inv-1");
    expect(got.copy).toMatch(/the return already covers it.*cancel the return first/);
    expect(got.copy).not.toMatch(/credit (note|memo)/);
  });
  it("an uncited credit memo says its amounts can't be lowered, names the way on; other codes are null", () => {
    expect(parseOrderEditBelowCredit(below({ uncited: true }))!.copy).toBe(
      "A credit memo on this invoice isn't tied to a line, so its amounts can't be lowered. Void the credit memo first, then give it again on the right line.",
    );
    expect(parseOrderEditBelowCredit(e409())).toBeNull();
    expect(codedToastCopy(below())).not.toContain("server text");
  });
});
