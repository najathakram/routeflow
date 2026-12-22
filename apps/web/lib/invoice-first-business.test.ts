import { isInvoiceFirstBusiness } from "./invoice-first-business";

describe("isInvoiceFirstBusiness", () => {
  it("is true only with the invoice-led switch on AND start mode sale", () => {
    expect(isInvoiceFirstBusiness({ invoiceLed: true, invoiceStartMode: "sale" })).toBe(true);
  });

  it.each([
    ["no settings", undefined],
    ["null settings", null],
    ["a missing field", { invoiceStartMode: "sale" }],
    ["a null field", { invoiceLed: null, invoiceStartMode: "sale" }],
    ["the switch off", { invoiceLed: false, invoiceStartMode: "sale" }],
    ["start mode chooser", { invoiceLed: true, invoiceStartMode: "chooser" }],
    ["no start mode", { invoiceLed: true }],
  ])("is false for %s", (_name, settings) => {
    expect(isInvoiceFirstBusiness(settings)).toBe(false);
  });
});
