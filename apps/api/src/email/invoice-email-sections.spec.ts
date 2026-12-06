import { EmailService } from "./email.service";
import {
  buildInvoiceEmailPayload,
  buildReminderEmailPayload,
} from "../invoices/invoice-email-payload";

jest.mock("nodemailer", () => ({ createTransport: jest.fn() }));

/**
 * W-1485 PR-2c: the invoice email and the payment reminder (one renderer) group lines by category with section
 * subtotals, by the same rules as the invoice PDF (planPdfSections): totals print only when they reconcile to the stored
 * subtotal; a null, blank or negative stored subtotal prints headings only.
 */
function makeService(): EmailService {
  const prisma = { getTenantId: () => "t1" } as any;
  return new EmailService(
    { get: () => undefined } as any,
    prisma,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
}

const line = (description: string, subtotal: number, productCategoryLabel: string | null) => ({
  description,
  qty: 1,
  unitPrice: subtotal,
  subtotal,
  productCategoryLabel,
});

const base = {
  customerName: "Acme Market",
  invoiceNumber: "INV-1001",
  issueDate: "Sep 1, 2026",
  dueDate: "Sep 30, 2026",
  total: 21.5,
};

const ITEMS = [
  line("Sample Cola", 12, "Beverages"),
  line("Sample Chips", 5.5, "Snacks"),
  line("Sample Juice", 4, "beverages "),
];

const html = (over: Record<string, unknown>) =>
  (makeService() as any).buildInvoiceEmail({ ...base, items: ITEMS, ...over }, "Acme Supply") as {
    html: string;
    text: string;
  };

describe("W-1485 PR-2c: category sections in the invoice email", () => {
  it("prints a heading per category, in first-seen order, with a subtotal that reconciles", () => {
    const { html: h, text } = html({ lineGrouping: "category", storedSubtotal: 21.5 });
    expect(h.indexOf("Beverages")).toBeLessThan(h.indexOf("Sample Cola"));
    expect(h.indexOf("Sample Juice")).toBeLessThan(h.indexOf("Snacks"));
    expect(h).toContain("Beverages subtotal");
    expect(h).toContain("$16.00");
    expect(h).toContain("Snacks subtotal");
    expect(text).toContain("Beverages subtotal: $16.00");
    expect(text.indexOf("Sample Juice")).toBeLessThan(text.indexOf("Snacks"));
  });

  it("prints headings but no section totals when they do not sum to the stored subtotal", () => {
    const { html: h, text } = html({ lineGrouping: "category", storedSubtotal: 99 });
    expect(h).toContain("Beverages");
    expect(h).not.toContain("subtotal");
    expect(text).not.toContain("subtotal");
  });

  it.each([null, undefined, -21.5])(
    "a stored subtotal of %s prints no section totals",
    (stored) => {
      const { html: h } = html({ lineGrouping: "category", storedSubtotal: stored });
      expect(h).toContain("Beverages");
      expect(h).not.toContain("subtotal");
    },
  );

  it("an ungrouped invoice renders exactly as before (no headings, no subtotals)", () => {
    const { html: h, text } = html({ lineGrouping: null, storedSubtotal: 21.5 });
    expect(h).not.toContain("Beverages subtotal");
    expect(h).not.toContain("Snacks");
    expect(text).not.toContain("subtotal");
  });

  it("a blank label lands in a trailing 'Other items' section; titles are HTML-escaped", () => {
    const { html: h } = html({
      lineGrouping: "category",
      storedSubtotal: 3,
      items: [line("Sample Fee", 1, null), line("Sample Tea", 2, "<b>Hot</b>")],
    });
    expect(h).not.toContain("<b>Hot</b>");
    expect(h).toContain("&lt;b&gt;Hot&lt;/b&gt;");
    expect(h.indexOf("Other items")).toBeGreaterThan(h.indexOf("Sample Tea"));
  });

  it("a reminder renders the same sections", () => {
    const { html: h } = html({ lineGrouping: "category", storedSubtotal: 21.5, isReminder: true });
    expect(h).toContain("Payment Reminder");
    expect(h).toContain("Beverages subtotal");
  });
});

describe("W-1485 PR-2c: the invoice and reminder payloads carry the grouping facts", () => {
  const inv = {
    id: "i1",
    invoiceNumber: "INV-1001",
    issueDate: new Date("2026-09-01"),
    dueDate: new Date("2026-09-30"),
    total: 21.5,
    subtotal: "21.50",
    lineGrouping: "category",
    customer: { businessName: "Acme Market" },
    payments: [],
    items: [
      {
        id: "a",
        position: 0,
        description: "Sample Cola",
        qty: 1,
        unitPrice: 12,
        subtotal: 12,
        productCategoryLabel: "Beverages",
      },
    ],
  };
  const ctx = {
    recipientEmail: "buyer@example.com",
    pdfUrl: undefined,
    attachment: undefined,
    hideOriginalPrice: false,
  };

  it.each([
    ["invoice", () => buildInvoiceEmailPayload(inv, ctx)],
    ["reminder", () => buildReminderEmailPayload(inv, ctx)],
  ])("%s payload: lineGrouping, storedSubtotal and each line's label", (_n, build) => {
    const p: any = build();
    expect(p.lineGrouping).toBe("category");
    expect(p.storedSubtotal).toBe(21.5);
    expect(p.items[0].productCategoryLabel).toBe("Beverages");
  });

  it("a null stored subtotal stays null (never coerced to 0)", () => {
    expect(
      (buildReminderEmailPayload({ ...inv, subtotal: null }, ctx) as any).storedSubtotal,
    ).toBeNull();
  });
});
