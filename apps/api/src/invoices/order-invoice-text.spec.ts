import { orderInvoiceText } from "./order-invoice-text";

/** IF-1S.R PR 3 (R-2620/R-2621 F1): the recurring sale's invoice stores today's template-run terms, never the defaults. */
describe("orderInvoiceText", () => {
  const issue = new Date("2026-12-08T00:00:00.000Z");
  const net30 = { defaultTerms: "Net 30", dueDays: 30 };
  const noBusinessText = { notes: null, terms: null };
  /** Order #7; `marker` = it began as an invoice-first draft (the one `order.invoice-first-draft` audit row). */
  const billed = (marker = false, mode = "off") => {
    const count = jest.fn(async () => (marker ? 1 : 0));
    const featureConfig = { getEffectiveMode: async () => mode };
    const order = { id: "o7", orderNumber: 7 };
    return { count, src: { db: { auditLog: { count } }, order, featureConfig, tenantId: "t1" } };
  };

  it("an order-built invoice takes the default terms: due in 30 days, labelled Net 30", async () => {
    const t = await orderInvoiceText({}, net30, noBusinessText, issue, billed().src);
    expect([t.dueDate?.toISOString(), t.paymentTermsLabel, t.terms, t.notes]).toEqual([
      "2027-01-07T00:00:00.000Z",
      "Net 30",
      "Net 30",
      "Order #7",
    ]);
  });

  it("plainTerms (the recurring sale) stores what a template run stores: no due date, no label, the business T&C", async () => {
    const t = await orderInvoiceText(
      { plainTerms: true, invoiceNotes: null },
      net30,
      { notes: null, terms: "Acme T&C" },
      issue,
      billed().src,
    );
    expect(t).toEqual({ dueDate: null, paymentTermsLabel: null, terms: "Acme T&C", notes: null });
    // the template's own terms win over the business T&C, as in create()
    expect(
      await orderInvoiceText(
        { plainTerms: true, terms: "Net 15" },
        net30,
        noBusinessText,
        issue,
        billed().src,
      ),
    ).toMatchObject({ dueDate: null, paymentTermsLabel: null, terms: "Net 15" });
  });

  it.each([
    ["on", null],
    ["off", "Order #7"],
  ])("W-2584: with the invoice-led switch %s the default note is %s", async (mode, notes) => {
    const text = (own: string | null) =>
      orderInvoiceText({}, net30, { notes: own, terms: null }, issue, billed(false, mode).src);
    expect((await text(null)).notes).toBe(notes);
    expect((await text("Thank you from Acme")).notes).toBe("Thank you from Acme");
  });

  it("W-1855: an invoice-first sale's invoice built with no notes option (a rebuild after a void) never prints Order #N", async () => {
    const invoiceFirst = billed(true);
    expect((await orderInvoiceText({}, net30, noBusinessText, issue, invoiceFirst.src)).notes).toBe(
      null,
    );
    // with a business default it prints the default, and the marker is not read at all
    const withDefault = billed(true);
    const t = await orderInvoiceText(
      {},
      net30,
      { notes: "Thank you from Acme", terms: null },
      issue,
      withDefault.src,
    );
    expect([t.notes, withDefault.count.mock.calls.length]).toEqual(["Thank you from Acme", 0]);
    // guard: an ordinary order still prints its number
    expect(
      (await orderInvoiceText({}, net30, noBusinessText, issue, billed(false).src)).notes,
    ).toBe("Order #7");
  });
});
