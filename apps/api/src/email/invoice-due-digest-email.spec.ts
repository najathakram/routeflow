import { buildInvoiceDueDigestEmail } from "./invoice-due-digest-email";

describe("buildInvoiceDueDigestEmail escaping (W-1489)", () => {
  it("escapes a customer name, an invoice number and the business name in the html", () => {
    const { html } = buildInvoiceDueDigestEmail({
      businessName: "Acme <b>Foods</b>",
      rows: [
        {
          invoiceNumber: "INV-<i>1</i>",
          customerName: '<script>alert("x")</script>',
          balance: 12.5,
          dueDate: "2026-09-16",
          offset: 1,
        },
      ],
    });
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<i>1</i>");
    expect(html).not.toContain("<b>Foods</b>");
  });
});
