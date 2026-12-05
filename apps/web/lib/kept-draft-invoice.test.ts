import {
  KEPT_DRAFT_TOAST,
  keptDraftInvoiceId,
  keptDraftToast,
  keptOrderId,
} from "./kept-draft-invoice";

const err = (data: unknown) => ({ response: { status: 400, data } });

describe("keptDraftInvoiceId (row 466 reads the kept draft; row 448 control: a validation refusal names none)", () => {
  it("reads the id from any post-commit failure body, whatever its code", () => {
    expect(keptDraftInvoiceId(err({ code: "EMAIL_SEND_FAILED", invoiceId: "inv-1" }))).toBe(
      "inv-1",
    );
    expect(
      keptDraftInvoiceId(err({ code: "INVOICE_CHANGED_CONCURRENTLY", invoiceId: "inv-2" })),
    ).toBe("inv-2");
    expect(keptDraftInvoiceId(err({ statusCode: 400, message: "boom", invoiceId: "inv-3" }))).toBe(
      "inv-3",
    );
  });

  it("VALIDATION_FAILED + invoiceId is a plain failure: nothing was committed, so no draft is named", () => {
    expect(keptDraftInvoiceId(err({ code: "VALIDATION_FAILED", invoiceId: "inv-x" }))).toBeNull();
  });

  it("no invoiceId, an empty or non-string one, or no body at all: null", () => {
    expect(keptDraftInvoiceId(err({ code: "EMAIL_SEND_FAILED" }))).toBeNull();
    expect(keptDraftInvoiceId(err({ invoiceId: "" }))).toBeNull();
    expect(keptDraftInvoiceId(err({ invoiceId: 42 }))).toBeNull();
    expect(keptDraftInvoiceId(new Error("Network Error"))).toBeNull();
    expect(keptDraftInvoiceId(null)).toBeNull();
  });

  it("keptOrderId reads the committed order the same way (the sale path)", () => {
    expect(keptOrderId(err({ orderId: "ord-1" }))).toBe("ord-1");
    expect(keptOrderId(err({ orderId: "" }))).toBeNull();
    expect(keptOrderId(null)).toBeNull();
  });
});

describe("keptDraftToast (C-2: a send refused for credit says why the draft was kept)", () => {
  it("CREDIT_LIMIT_EXCEEDED: the fixed credit sentence from the body's figures, never the server's text", () => {
    const refused = {
      response: {
        status: 409,
        data: { code: "CREDIT_LIMIT_EXCEEDED", limit: 1000, exposure: 1100, message: "raw" },
      },
    };
    const t = keptDraftToast(refused);
    expect(t.title).toBe(KEPT_DRAFT_TOAST.title);
    expect(t.description).toMatch(/\$1100\.00, over their \$1000\.00 credit limit/);
    expect(t.description).not.toMatch(/raw/);
  });

  it("any other failure (or none): the plain kept-draft copy", () => {
    expect(keptDraftToast(err({ code: "EMAIL_SEND_FAILED", invoiceId: "inv-1" }))).toEqual(
      KEPT_DRAFT_TOAST,
    );
    expect(keptDraftToast(undefined)).toEqual(KEPT_DRAFT_TOAST);
  });
});
