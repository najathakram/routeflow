import * as fs from "fs";
import * as path from "path";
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
    const { html: h, text } = html({ sectionGrouping: "category", storedSubtotal: 21.5 });
    expect(h.indexOf("Beverages")).toBeLessThan(h.indexOf("Sample Cola"));
    expect(h.indexOf("Sample Juice")).toBeLessThan(h.indexOf("Snacks"));
    expect(h).toContain("Beverages subtotal");
    expect(h).toContain("$16.00");
    expect(h).toContain("Snacks subtotal");
    expect(text).toContain("Beverages subtotal: $16.00");
    expect(text.indexOf("Sample Juice")).toBeLessThan(text.indexOf("Snacks"));
  });

  it("prints headings but no section totals when they do not sum to the stored subtotal", () => {
    const { html: h, text } = html({ sectionGrouping: "category", storedSubtotal: 99 });
    expect(h).toContain("Beverages");
    expect(h).not.toContain("subtotal");
    expect(text).not.toContain("subtotal");
  });

  it.each([null, undefined, -21.5])(
    "a stored subtotal of %s prints no section totals",
    (stored) => {
      const { html: h } = html({ sectionGrouping: "category", storedSubtotal: stored });
      expect(h).toContain("Beverages");
      expect(h).not.toContain("subtotal");
    },
  );

  it("an ungrouped invoice renders exactly as before (no headings, no subtotals)", () => {
    const { html: h, text } = html({ sectionGrouping: null, storedSubtotal: 21.5 });
    expect(h).not.toContain("Beverages subtotal");
    expect(h).not.toContain("Snacks");
    expect(text).not.toContain("subtotal");
  });

  it("a blank label lands in a trailing 'Other items' section; titles are HTML-escaped", () => {
    const { html: h } = html({
      sectionGrouping: "category",
      storedSubtotal: 3,
      items: [line("Sample Fee", 1, null), line("Sample Tea", 2, "<b>Hot</b>")],
    });
    expect(h).not.toContain("<b>Hot</b>");
    expect(h).toContain("&lt;b&gt;Hot&lt;/b&gt;");
    expect(h.indexOf("Other items")).toBeGreaterThan(h.indexOf("Sample Tea"));
  });

  it("a reminder renders the same sections", () => {
    const { html: h } = html({
      sectionGrouping: "category",
      storedSubtotal: 21.5,
      isReminder: true,
    });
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
  ])("%s payload: sectionGrouping, storedSubtotal and each line's label", (_n, build) => {
    const p: any = build();
    expect(p.sectionGrouping).toBe("category");
    expect(p.storedSubtotal).toBe(21.5);
    expect(p.items[0].productCategoryLabel).toBe("Beverages");
  });

  it("a null stored subtotal stays null (never coerced to 0)", () => {
    expect(
      (buildReminderEmailPayload({ ...inv, subtotal: null }, ctx) as any).storedSubtotal,
    ).toBeNull();
  });
});

describe("W-1485 PR-2c review fixes", () => {
  it("hideSectionSubtotals drops the subtotal rows (html and text) but keeps headings and lines, like the PDF", () => {
    const on = html({
      sectionGrouping: "category",
      storedSubtotal: 21.5,
      hideSectionSubtotals: true,
    });
    expect(on.html).toContain("Beverages");
    expect(on.html).toContain("Sample Cola");
    expect(on.html).not.toContain("subtotal");
    expect(on.text).not.toContain("subtotal");
    const rem = html({
      sectionGrouping: "category",
      storedSubtotal: 21.5,
      hideSectionSubtotals: true,
      isReminder: true,
    });
    expect(rem.html).not.toContain("subtotal");
    expect(rem.text).not.toContain("subtotal");
    expect(
      html({ sectionGrouping: "category", storedSubtotal: 21.5, hideSectionSubtotals: false }).html,
    ).toContain("Beverages subtotal");
  });

  it("both payloads carry hideSectionSubtotals (default false)", () => {
    const inv = {
      id: "i1",
      invoiceNumber: "INV-1",
      issueDate: new Date("2026-09-01"),
      dueDate: new Date("2026-09-30"),
      total: 1,
      subtotal: 1,
      lineGrouping: "category",
      customer: { businessName: "Acme" },
      payments: [],
      items: [],
    };
    const ctx = {
      recipientEmail: "buyer@example.com",
      pdfUrl: undefined,
      attachment: undefined,
      hideOriginalPrice: false,
    };
    expect(
      (buildInvoiceEmailPayload(inv, { ...ctx, hideSectionSubtotals: true }) as any)
        .hideSectionSubtotals,
    ).toBe(true);
    expect(
      (buildReminderEmailPayload(inv, { ...ctx, hideSectionSubtotals: true }) as any)
        .hideSectionSubtotals,
    ).toBe(true);
    expect((buildInvoiceEmailPayload(inv, ctx) as any).hideSectionSubtotals).toBe(false);
    expect((buildReminderEmailPayload(inv, ctx) as any).hideSectionSubtotals).toBe(false);
  });

  it("an NSF fee line goes last in Other items (as on the PDF); payloads carry systemKind", () => {
    const items = [
      { ...line("Sample Fee", 3, null), systemKind: "NSF_FEE" },
      line("Sample Manual", 2, null),
      line("Sample Cola", 12, "Beverages"),
    ];
    const { html: h, text } = html({ sectionGrouping: "category", storedSubtotal: 17, items });
    expect(h.indexOf("Sample Manual")).toBeLessThan(h.indexOf("Sample Fee"));
    expect(text.indexOf("Sample Manual")).toBeLessThan(text.indexOf("Sample Fee"));
    const inv = {
      id: "i1",
      invoiceNumber: "INV-1",
      issueDate: new Date("2026-09-01"),
      dueDate: new Date("2026-09-30"),
      total: 3,
      subtotal: 3,
      lineGrouping: "category",
      customer: { businessName: "Acme" },
      payments: [],
      items: [
        {
          id: "a",
          position: 0,
          description: "Sample Fee",
          qty: 1,
          unitPrice: 3,
          subtotal: 3,
          systemKind: "NSF_FEE",
        },
      ],
    };
    const ctx = {
      recipientEmail: "buyer@example.com",
      pdfUrl: undefined,
      attachment: undefined,
      hideOriginalPrice: false,
    };
    expect((buildInvoiceEmailPayload(inv, ctx) as any).items[0].systemKind).toBe("NSF_FEE");
    expect((buildReminderEmailPayload(inv, ctx) as any).items[0].systemKind).toBe("NSF_FEE");
  });

  it("an ungrouped email is byte-identical to master's output (captured literal, html and text, invoice and reminder)", () => {
    const master = JSON.parse(
      fs.readFileSync(path.join(__dirname, "fixtures/master-ungrouped-email.json"), "utf8"),
    );
    const params = {
      customerName: "Acme Market",
      invoiceNumber: "INV-1001",
      issueDate: "Sep 1, 2026",
      dueDate: "Sep 30, 2026",
      paymentTermsLabel: "Net 30",
      total: 31.5,
      totalPaid: 5,
      balanceDue: 26.5,
      items: [
        {
          description: "Sample Cola 12pk",
          qty: 2,
          unitPrice: 6,
          subtotal: 12,
          msrp: 1.5,
          originalPrice: 7,
          priceType: "TIER",
          promoFreeUnits: 1,
        },
        {
          description: "Sample Chips",
          qty: 1,
          unitPrice: 5.5,
          subtotal: 5.5,
          boxes: 1,
          pieces: 0,
          unitLabel: "Case",
          unitsPerBox: 12,
        },
        { description: "Sample Fee", qty: 1, unitPrice: 14, subtotal: 14, systemKind: "NSF_FEE" },
      ],
      pdfUrl: "https://files.example.com/inv.pdf",
    };
    const svc = makeService() as any;
    // with the new fields absent, and with them present but grouping off and labels set
    for (const extra of [
      {},
      { sectionGrouping: null, storedSubtotal: 31.5, hideSectionSubtotals: true },
    ]) {
      const withLabels = {
        ...params,
        ...extra,
        items: params.items.map((i) => ({ ...i, productCategoryLabel: "Beverages" })),
      };
      for (const p of [{ ...params, ...extra }, withLabels]) {
        expect(svc.buildInvoiceEmail(p, "Acme Supply")).toEqual(master.out);
        expect(svc.buildInvoiceEmail({ ...p, isReminder: true }, "Acme Supply")).toEqual(
          master.rem,
        );
      }
    }
  });
});

describe("W-1367 PR-2/3: category summary in the invoice email", () => {
  const SUMMARY = "Summary by category";
  const grouped = { sectionGrouping: "category", storedSubtotal: 21.5, showCategorySummary: true };

  it("is off by default: no summary until the tenant turns it on", () => {
    for (const showCategorySummary of [undefined, false]) {
      const out = html({ ...grouped, showCategorySummary });
      expect(out.html).not.toContain(SUMMARY);
      expect(out.text).not.toContain(SUMMARY);
    }
  });

  it("prints one row per category with the reconciled totals, in html and text", () => {
    const { html: h, text } = html(grouped);
    expect(h).toContain(SUMMARY);
    expect(h.indexOf(SUMMARY)).toBeGreaterThan(h.indexOf("Sample Chips"));
    expect(text).toContain(`${SUMMARY}\nBeverages: $16.00\nSnacks: $5.50`);
  });

  it("the title row is styled apart from a category heading row", () => {
    const { html: h } = html(grouped);
    const row = (needle: string) =>
      h.slice(h.lastIndexOf("<tr>", h.indexOf(needle)), h.indexOf("</tr>", h.indexOf(needle)));
    expect(row(SUMMARY)).not.toContain("background:#f9fafb");
    expect(row(SUMMARY)).toContain("text-transform:uppercase");
    expect(row(">Beverages<")).toContain("background:#f9fafb");
  });

  it("is hidden when the totals do not reconcile, when ungrouped, or for a null or negative stored subtotal", () => {
    for (const over of [
      { storedSubtotal: 99 },
      { storedSubtotal: null },
      { storedSubtotal: -21.5 },
      { sectionGrouping: null },
    ]) {
      const out = html({ ...grouped, ...over });
      expect(out.html).not.toContain(SUMMARY);
      expect(out.text).not.toContain(SUMMARY);
    }
  });

  it("is independent of hideSectionSubtotals", () => {
    const out = html({ ...grouped, hideSectionSubtotals: true });
    expect(out.html).toContain(SUMMARY);
    expect(out.html).not.toContain("Beverages subtotal");
  });

  it("is hidden for a single category and HTML-escapes titles", () => {
    expect(
      html({ ...grouped, storedSubtotal: 5.5, items: [line("Sample Chips", 5.5, "Snacks")] }).html,
    ).not.toContain(SUMMARY);
    const { html: h } = html({
      ...grouped,
      storedSubtotal: 3,
      items: [line("Sample Fee", 1, null), line("Sample Tea", 2, "<b>Hot</b>")],
    });
    expect(h).toContain(SUMMARY);
    expect(h).toContain("&lt;b&gt;Hot&lt;/b&gt;");
  });

  it("the payload builders carry showCategorySummary, false when absent", () => {
    const inv = { id: "i1", invoiceNumber: "INV-1", customer: {}, items: [], total: 0 } as any;
    const ctx = {
      recipientEmail: "buyer@example.com",
      pdfUrl: undefined,
      attachment: undefined,
      hideOriginalPrice: false,
    };
    expect(
      buildInvoiceEmailPayload(inv, { ...ctx, showCategorySummary: true }).showCategorySummary,
    ).toBe(true);
    expect(buildInvoiceEmailPayload(inv, ctx).showCategorySummary).toBe(false);
    expect(
      buildReminderEmailPayload(inv, { ...ctx, showCategorySummary: true }).showCategorySummary,
    ).toBe(true);
    expect(buildReminderEmailPayload(inv, ctx).showCategorySummary).toBe(false);
  });
});
