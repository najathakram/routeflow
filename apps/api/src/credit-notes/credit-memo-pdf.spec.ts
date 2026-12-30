/**
 * W-3658: the paper for a credit memo. Every figure is the stored one the memo page shows, one line per invoice it was
 * used on, a void memo says "Void", and there is no payment text anywhere.
 */
import * as path from "path";
import { compilePdfTsx, walkPdfTree } from "../invoices/testing/invoice-pdf-template-tree";
import { buildCreditMemoPdfModel, type CreditMemoPdfSource } from "./credit-memo-pdf-model";

const NOW = new Date("2026-12-20T12:00:00.000Z");

const source = (over: Partial<CreditMemoPdfSource> = {}): CreditMemoPdfSource => ({
  creditNoteNumber: "CN-0001",
  status: "ISSUED",
  createdAt: new Date("2026-12-01T15:00:00.000Z"),
  expiresAt: null,
  amount: "1234.50",
  amountUsed: "70.00",
  amountApplied: 30,
  paidOut: 40,
  customer: { businessName: "Acme Market" },
  invoice: { invoiceNumber: "INV-7" },
  lines: [{ description: "Cola 12oz", quantity: "24 pcs (2 Cases)", amount: "1200.00" }],
  linesTax: 34.5,
  uses: [
    { invoiceNumber: "INV-9", amount: 20, status: "LIVE" },
    { invoiceNumber: "INV-10", amount: 10, status: "LIVE" },
    { invoiceNumber: "INV-11", amount: 99, status: "UNDONE" },
  ],
  ...over,
});

const PAYMENT_TEXT =
  /pay now|payable|remit|due date|\bdue\b|balance due|amount due|how to pay|payment (link|method|terms)|bank|routing|zelle/i;

describe("credit memo paper: words and figures (W-3658)", () => {
  it("prints the stored figures to the cent, the same ones the page shows", () => {
    const m = buildCreditMemoPdfModel(source(), "UTC", NOW);
    expect(m.number).toBe("CN-0001");
    expect(m.title).toBe("Credit memo CN-0001");
    expect(m.dateLabel).toBe("Dec 1, 2026");
    expect(m.customerName).toBe("Acme Market");
    expect(m.amount).toBe("$1,234.50");
    expect(m.totals).toEqual([
      { label: "Applied", value: "$30.00" },
      { label: "Refunded", value: "$40.00" },
    ]);
    expect(m.remaining).toBe("$1,164.50");
    expect(m.rows).toEqual([
      { description: "Cola 12oz", quantity: "24 pcs (2 Cases)", amount: "$1,200.00" },
    ]);
    expect(m.linesAreBeforeTax).toBe(true);
  });

  it("lists one line for each invoice it was used on, and no undone use", () => {
    const m = buildCreditMemoPdfModel(source(), "UTC", NOW);
    expect(m.uses).toEqual(["Used $20.00 on INV-9", "Used $10.00 on INV-10"]);
  });

  it("a memo with no stored lines prints one line for its whole amount", () => {
    const m = buildCreditMemoPdfModel(source({ lines: [], paidOut: 0 }), "UTC", NOW);
    expect(m.rows).toEqual([{ description: "Credit", quantity: null, amount: "$1,234.50" }]);
    expect(m.linesAreBeforeTax).toBe(false);
    expect(m.totals).toEqual([{ label: "Applied", value: "$30.00" }]);
  });

  it("a void memo says Void and has nothing left", () => {
    const m = buildCreditMemoPdfModel(
      source({ status: "VOID", amountUsed: "0", amountApplied: 0, paidOut: 0, uses: [] }),
      "UTC",
      NOW,
    );
    expect(m.statusLabel).toBe("Void");
    expect(m.remaining).toBe("$0.00");
  });

  it("says when it expires, and that it has", () => {
    const at = new Date("2027-01-31T00:00:00.000Z");
    expect(buildCreditMemoPdfModel(source({ expiresAt: at }), "UTC", NOW).expiryLabel).toBe(
      "Expires Jan 31, 2027",
    );
    const past = new Date("2026-12-10T00:00:00.000Z");
    const expired = buildCreditMemoPdfModel(source({ expiresAt: past }), "UTC", NOW);
    expect(expired.expiryLabel).toBe("Expired Dec 10, 2026");
    expect(expired.remaining).toBe("$1,164.50"); // what the page shows on an expired memo
  });

  it("dates the memo on the business's day, as the page does", () => {
    const late = new Date("2026-12-02T03:00:00.000Z");
    const m = buildCreditMemoPdfModel(source({ createdAt: late }), "America/Chicago", NOW);
    expect(m.dateLabel).toBe("Dec 1, 2026");
  });
});

describe("credit memo paper: line amounts never add up to more than the memo (W-3658)", () => {
  const line = (amount: string | null, description = "Cola 12oz", quantity = "24 pcs") => ({
    description,
    quantity,
    amount,
  });
  const build = (amount: string, lines: CreditMemoPdfSource["lines"], linesTax = 0) =>
    buildCreditMemoPdfModel(source({ amount, lines, linesTax }), "UTC", NOW);

  it.each<[string, string, string[], number?]>([
    ["cut down by an invoice void", "40.00", ["100.00"]],
    ["a hold approved for less", "99.99", ["60.00", "40.00"]],
    // 100.00 + 8.25 tax approved for 104.00; the approval scales the stored tax to 7.93
    ["a taxed hold approved for less, still above its lines", "104.00", ["60.00", "40.00"], 7.93],
    ["a taxed hold approved for exactly its lines", "100.00", ["60.00", "40.00"], 7.62],
    ["a memo that stored only some of its lines", "100.00", ["60.00"]],
  ])(
    "%s: names and quantities stay, line amounts and the tax words go",
    (_n, amount, amounts, tax = 0) => {
      const m = build(
        amount,
        amounts.map((a) => line(a)),
        tax,
      );
      expect(m.rows).toEqual(
        amounts.map(() => ({ description: "Cola 12oz", quantity: "24 pcs", amount: null })),
      );
      expect(m.linesAreBeforeTax).toBe(false);
      expect(m.amount).toBe(`$${amount}`);
    },
  );

  it("lines equal to the memo print their amounts and no tax words, float dust included", () => {
    const m = build("0.30", [line("0.10"), line("0.20")]);
    expect(m.rows.map((r) => r.amount)).toEqual(["$0.10", "$0.20"]);
    expect(m.linesAreBeforeTax).toBe(false);
  });

  it("a taxed return says its lines are before tax", () => {
    const m = build("108.25", [line("100.00")], 8.25);
    expect(m.rows[0].amount).toBe("$100.00");
    expect(m.linesAreBeforeTax).toBe(true);
  });

  it("a line with no stored amount prints its name and quantity, with no tax words when none has one", () => {
    const m = build("24.00", [line(null)]);
    expect(m.rows).toEqual([{ description: "Cola 12oz", quantity: "24 pcs", amount: null }]);
    expect(m.linesAreBeforeTax).toBe(false);
  });
});

/** Every string drawn by the real template (compiled here: Jest has no .tsx transform). */
function drawnText(model: ReturnType<typeof buildCreditMemoPdfModel>, logo?: string): string[] {
  const { CreditMemoPdfTemplate } = compilePdfTsx(
    path.join(__dirname, "credit-memo-pdf-template.tsx"),
  ) as { CreditMemoPdfTemplate: (p: Record<string, unknown>) => unknown };
  const tenant = {
    businessName: "Acme Supply",
    addressLine1: null,
    addressLine2: null,
    city: null,
    state: null,
    zip: null,
    country: null,
    phone: null,
    website: null,
    customerEmail: null,
    primaryColor: null,
    logoKey: null,
    logoDataUri: logo,
  };
  const els = walkPdfTree(CreditMemoPdfTemplate({ model, tenant, generatedAt: NOW }));
  const out: string[] = [];
  for (const el of els) {
    const kids = ([] as unknown[]).concat(el.props?.children ?? []);
    const own = kids.filter((k) => typeof k === "string" || typeof k === "number").join("");
    if (own) out.push(own);
    if (typeof el.props?.src === "string") out.push(el.props.src);
  }
  return out;
}

describe("credit memo paper: the drawn page (W-3658)", () => {
  it("carries the words Credit memo, the number, customer, lines, uses, what is left and the logo", () => {
    const text = drawnText(buildCreditMemoPdfModel(source(), "UTC", NOW), "data:image/png;base64,");
    for (const want of [
      "Credit memo",
      "CN-0001",
      "Acme Market",
      "Cola 12oz",
      "$1,200.00",
      "$1,234.50",
      "Used $20.00 on INV-9",
      "Used $10.00 on INV-10",
      "$1,164.50",
      "data:image/png;base64,",
    ]) {
      expect(text.join("\n")).toContain(want);
    }
  });

  it("a cut memo draws names and quantities and only its own amount", () => {
    const cut = source({ amount: "40.00", amountUsed: "40.00", amountApplied: 40, paidOut: 0 });
    cut.lines = [{ description: "Cola 12oz", quantity: "24 pcs", amount: "100.00" }];
    const text = drawnText(buildCreditMemoPdfModel(cut, "UTC", NOW));
    expect(text).toEqual(expect.arrayContaining(["Cola 12oz", "Quantity", "24 pcs", "$40.00"]));
    expect(text.join("\n")).not.toMatch(/100\.00|before tax/);
    expect(text).not.toContain("Amount");
  });

  it("a lump sum has no quantity column", () => {
    const text = drawnText(buildCreditMemoPdfModel(source({ lines: [] }), "UTC", NOW));
    expect(text).toEqual(expect.arrayContaining(["Credit", "Amount"]));
    expect(text).not.toContain("Quantity");
  });

  it("prints Void on a void memo and only then", () => {
    const voided = buildCreditMemoPdfModel(source({ status: "VOID", uses: [] }), "UTC", NOW);
    expect(drawnText(voided)).toContain("Void");
    expect(drawnText(buildCreditMemoPdfModel(source(), "UTC", NOW))).not.toContain("Void");
  });

  it("has no payment text", () => {
    const text = drawnText(buildCreditMemoPdfModel(source(), "UTC", NOW)).join("\n");
    expect(text).not.toMatch(PAYMENT_TEXT);
  });

  it("never prints the memo's reason: it is the staff's own note", () => {
    const memo = { ...source(), reason: "Damaged case, second time" };
    const text = drawnText(buildCreditMemoPdfModel(memo, "UTC", NOW)).join("\n");
    expect(text).not.toMatch(/reason|second time/i);
  });
});
