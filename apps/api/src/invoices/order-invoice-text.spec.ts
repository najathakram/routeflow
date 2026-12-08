import { orderInvoiceText } from "./order-invoice-text";

/** IF-1S.R PR 3 (R-2620/R-2621 F1): the recurring sale's invoice stores today's template-run terms, never the defaults. */
describe("orderInvoiceText", () => {
  const issue = new Date("2026-12-08T00:00:00.000Z");
  const net30 = { defaultTerms: "Net 30", dueDays: 30 };
  const noBusinessText = { notes: null, terms: null };

  it("an order-built invoice takes the default terms: due in 30 days, labelled Net 30", () => {
    const t = orderInvoiceText({}, net30, noBusinessText, issue, 7);
    expect([t.dueDate?.toISOString(), t.paymentTermsLabel, t.terms, t.notes]).toEqual([
      "2027-01-07T00:00:00.000Z",
      "Net 30",
      "Net 30",
      "Order #7",
    ]);
  });

  it("plainTerms (the recurring sale) stores what a template run stores: no due date, no label, the business T&C", () => {
    const t = orderInvoiceText(
      { plainTerms: true, invoiceNotes: null },
      net30,
      { notes: null, terms: "Acme T&C" },
      issue,
      7,
    );
    expect(t).toEqual({ dueDate: null, paymentTermsLabel: null, terms: "Acme T&C", notes: null });
    // the template's own terms win over the business T&C, as in create()
    expect(
      orderInvoiceText({ plainTerms: true, terms: "Net 15" }, net30, noBusinessText, issue, 7),
    ).toMatchObject({ dueDate: null, paymentTermsLabel: null, terms: "Net 15" });
  });
});
