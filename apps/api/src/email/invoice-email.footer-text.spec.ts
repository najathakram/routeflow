import { EmailService } from "./email.service";

jest.mock("nodemailer", () => ({ createTransport: jest.fn() }));

/** W-1486 PR-B+C: the tenant's footer text closes the invoice email as plain text, never markup. */
function makeService(): EmailService {
  const prisma = {
    getTenantId: () => "t1",
    forTenant: () => ({
      systemConfig: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
      },
    }),
    tenantConfig: { findFirst: jest.fn().mockResolvedValue(null) },
    user: { findFirst: jest.fn().mockResolvedValue(null) },
  } as any;
  const mailboxSend = {
    trySend: jest.fn().mockResolvedValue({ delivered: false, transport: "mailbox" }),
  } as any;
  return new EmailService(
    { get: () => undefined } as any,
    prisma,
    { decrypt: (v: string) => v } as any,
    mailboxSend,
    { record: jest.fn() } as any,
    {} as any,
  );
}

const build = (over: Record<string, unknown> = {}) =>
  (makeService() as any).buildInvoiceEmail(
    {
      customerName: "Acme Market",
      invoiceNumber: "INV-1001",
      issueDate: "Oct 7, 2026",
      dueDate: "Nov 6, 2026",
      total: 12,
      totalPaid: 0,
      balanceDue: 12,
      items: [{ description: "Sample Cola 12pk", qty: 1, unitPrice: 12, subtotal: 12 }],
      ...over,
    },
    "Acme Supply",
  ) as { html: string; text: string };

describe("invoice e-mail footer text (W-1486 PR-B+C)", () => {
  it("prints the text in the HTML and the text part", () => {
    const { html, text } = build({ footerText: "Thank you, Acme." });
    expect(html).toContain("Thank you, Acme.");
    expect(text).toContain("Thank you, Acme.");
  });

  it("escapes markup: the HTML carries no live tag from the text", () => {
    const { html } = build({ footerText: '<script>alert(1)</script><b onclick="x">hi</b>' });
    expect(html).not.toContain("<script>alert(1)");
    expect(html).not.toContain('<b onclick="x">');
    expect(html).toContain("&lt;script&gt;");
  });

  it("a payment reminder leaves the footer text out", () => {
    const { html, text } = build({ footerText: "Thank you, Acme.", isReminder: true });
    expect(html).not.toContain("Thank you, Acme.");
    expect(text).not.toContain("Thank you, Acme.");
  });

  it("empty or absent prints nothing extra", () => {
    const base = build();
    expect(build({ footerText: "" })).toEqual(base);
    expect(build({ footerText: "   " })).toEqual(base);
  });
});

describe("invoice e-mail hideDueTerms (W-1486)", () => {
  const dep = { depositAmount: 3, depositDueDate: "Oct 7, 2026", paymentTermsLabel: "Net 30" };
  it("drops the Due Date and Terms rows but keeps the deposit schedule", () => {
    const { html, text } = build({ ...dep, hideDueTerms: true });
    for (const body of [html, text]) {
      expect(body).not.toMatch(/Due Date/);
      expect(body).not.toMatch(/Terms/);
      expect(body).toContain("Remainder due by Nov 6, 2026");
    }
  });
  it("off keeps both rows; a reminder ignores it", () => {
    expect(build({ ...dep }).html).toMatch(/Due Date/);
    expect(build({ ...dep, hideDueTerms: true, isReminder: true }).html).toMatch(/Due Date/);
  });
});
