import { isInvoiceFirstBusiness, isInvoicesOnlyBusiness } from "./invoice-first-business";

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

// W-2923: "Invoices only" starts on the sale as "sale" does, and has its own yes/no for hiding orders.
describe("the invoices_only mode", () => {
  it.each([true, false])("with the invoice-led switch %s", (invoiceLed) => {
    const settings = { invoiceLed, invoiceStartMode: "invoices_only" };
    expect(isInvoiceFirstBusiness(settings)).toBe(invoiceLed);
    expect(isInvoicesOnlyBusiness(settings)).toBe(true);
  });

  it.each([undefined, null, {}, { invoiceStartMode: "chooser" }, { invoiceStartMode: "sale" }])(
    "%j hides nothing",
    (settings) => expect(isInvoicesOnlyBusiness(settings)).toBe(false),
  );
});
