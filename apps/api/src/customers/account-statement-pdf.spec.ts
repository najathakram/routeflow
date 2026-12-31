/**
 * SA-1078 (W-1096) PR-3 rows PD1–PD5. Jest cannot load react-pdf or the `.tsx` templates (they are stubbed in
 * package.json's moduleNameMapper), so: PD1 and PD3 are proven on the pure model that holds every word and figure the
 * page prints; PD4 pins the template's layout rules from its source; PD2 and PD5 go through the service with storage and
 * the read mocked at the boundary. A real render (letterhead, logo failure, 150 rows) is proven outside Jest on the built
 * output — see the PR body.
 */
import { readFileSync } from "fs";
import { join } from "path";
import {
  PAYMENT_METHOD_LABELS,
  type AccountStatement,
  type AccountStatementInvoice,
} from "@routeflow/types";

let mockRendered: any[] = [];
jest.mock("@react-pdf/renderer", () => ({
  renderToBuffer: jest.fn(async (element: any) => {
    mockRendered.push(element);
    return Buffer.from("%PDF-test");
  }),
}));
const mockBuild = jest.fn();
jest.mock("./account-statement", () => ({
  ...jest.requireActual("./account-statement"),
  buildAccountStatement: (...args: unknown[]) => mockBuild(...args),
}));

import { StatementPdfService } from "../buyer/statement-pdf.service";
import {
  buildAccountStatementPdfModel,
  fmtMoney,
  methodWords,
} from "./account-statement-pdf-model";
import { createMockPrisma } from "../testing/prisma-mock";

const invoice = (
  n: number,
  over: Partial<AccountStatementInvoice> = {},
): AccountStatementInvoice => ({
  id: `inv-${n}`,
  invoiceNumber: `INV-${1000 + n}`,
  issueDate: "2026-09-01T00:00:00.000Z",
  dueDate: "2026-09-15T00:00:00.000Z",
  total: 100.5,
  paid: 20.25,
  credit: 0,
  unpaid: 80.25,
  daysLate: 12,
  ...over,
});

const statement = (over: Partial<AccountStatement> = {}): AccountStatement => ({
  asOf: "2026-10-31",
  customer: { id: "c1", businessName: "Buyer Co" },
  openBalance: 160.5,
  overdue: 80.25,
  creditAvailable: 30,
  afterCredit: 130.5,
  waitingToClear: 15,
  openInvoices: [invoice(1), invoice(2, { daysLate: 0, dueDate: null })],
  recentPayments: [
    {
      date: "2026-10-20T15:00:00.000Z",
      kind: "PAYMENT",
      method: "CHECK",
      reference: "1042",
      invoiceNumber: "INV-1001",
      amount: 50,
    },
    {
      date: "2026-10-18T15:00:00.000Z",
      kind: "CREDIT",
      method: "CREDIT_NOTE",
      reference: null,
      invoiceNumber: "INV-1002",
      amount: 10,
    },
  ],
  recentPaymentsTruncated: false,
  credits: [
    {
      kind: "CREDIT_NOTE",
      id: "cn1",
      number: "CN-7",
      date: "2026-10-01T00:00:00.000Z",
      reason: "Damaged goods",
      remaining: 30,
      expiresAt: null,
    },
  ],
  ...over,
});

/** Every string the page prints, in order. */
const allText = (s: AccountStatement): string => {
  const m = buildAccountStatementPdfModel(s);
  return [
    m.title,
    m.asOfLabel,
    m.customerName,
    ...m.summary.flatMap((l) => [l.label, l.value]),
    ...m.invoices.flatMap((r) => [
      r.invoice,
      r.due,
      r.late ?? "",
      r.total,
      r.paid,
      r.credit,
      r.unpaid,
    ]),
    ...m.payments.flatMap((p) => [p.date, p.what, p.amount]),
    m.paymentsNote ?? "",
    ...m.credits.flatMap((c) => [c.date, c.what, c.amount]),
    m.foot.label,
    m.foot.value,
  ].join(" | ");
};

describe("PD1: every figure on the page is the read's, to the cent", () => {
  it("SA-1211 BF-7: a figure of 5500 groups its thousands (red on $5500.00)", () => {
    expect(fmtMoney(5500)).toBe("$5,500.00");
    expect(fmtMoney(-1234.5)).toBe("$1,234.50");
  });

  it("carries the open balance, overdue, credit, after credit, waiting, each row and the foot", () => {
    const m = buildAccountStatementPdfModel(statement());
    expect(m.summary).toEqual([
      { label: "Open balance", value: "$160.50", tone: "danger" },
      { label: "Overdue", value: "$80.25", tone: "danger" },
      { label: "Credit available", value: "$30.00", tone: "success" },
      { label: "After credit", value: "$130.50", tone: "plain" },
      { label: "Waiting to clear", value: "$15.00", tone: "plain" },
    ]);
    expect(m.asOfLabel).toBe("As of Oct 31, 2026");
    expect(m.invoices[0]).toMatchObject({
      invoice: "INV-1001",
      due: "Sep 15, 2026",
      late: "12 days late",
      total: "$100.50",
      paid: "$20.25",
      unpaid: "$80.25",
    });
    expect(m.invoices[1]).toMatchObject({ due: "—", late: null });
    expect(m.invoices.map((r) => r.notSent)).toEqual([null, null]);
    expect(m.foot).toEqual({ label: "Open balance", value: "$160.50" });
  });

  it("prints the rows' unpaid column and the foot from the same numbers the read gave", () => {
    const s = statement();
    const m = buildAccountStatementPdfModel(s);
    expect(m.invoices.map((r) => r.unpaid)).toEqual(
      s.openInvoices.map((i) => `$${i.unpaid.toFixed(2)}`),
    );
    expect(m.foot.value).toBe(`$${s.openBalance.toFixed(2)}`);
  });

  it("W-3827: prints the customer number after the name", () => {
    const s = statement();
    s.customer.customerNumber = "1001";
    expect(buildAccountStatementPdfModel(s).customerName).toBe(`${s.customer.businessName} #1001`);
  });

  it("says '1 day late' in the singular", () => {
    const m = buildAccountStatementPdfModel(
      statement({ openInvoices: [invoice(1, { daysLate: 1 })] }),
    );
    expect(m.invoices[0].late).toBe("1 day late");
  });

  it("leaves out Overdue, Credit, After credit and Waiting when there is none", () => {
    const m = buildAccountStatementPdfModel(
      statement({
        overdue: 0,
        creditAvailable: 0,
        afterCredit: 160.5,
        waitingToClear: 0,
        credits: [],
      }),
    );
    expect(m.summary.map((l) => l.label)).toEqual(["Open balance"]);
    expect(m.credits).toEqual([]);
  });

  it("drops the Credit column when no row has credit applied, and keeps it when one does", () => {
    expect(buildAccountStatementPdfModel(statement()).showCreditColumn).toBe(false);
    const withCredit = buildAccountStatementPdfModel(
      statement({ openInvoices: [invoice(1, { credit: 5, unpaid: 75.25 })] }),
    );
    expect(withCredit.showCreditColumn).toBe(true);
    expect(withCredit.invoices[0].credit).toBe("$5.00");
  });

  it("at $0 owed: no open rows, a green zero, and the credit and recent payments still print", () => {
    const m = buildAccountStatementPdfModel(
      statement({ openBalance: 0, overdue: 0, afterCredit: 0, openInvoices: [] }),
    );
    expect(m.invoices).toEqual([]);
    expect(m.summary[0]).toEqual({ label: "Open balance", value: "$0.00", tone: "success" });
    expect(m.payments).toHaveLength(2);
    expect(m.credits).toHaveLength(1);
  });

  it("W-2591: a payment moved whole to credit says so beside its $0.00", () => {
    const [check, credit] = statement().recentPayments;
    const m = buildAccountStatementPdfModel(
      statement({ recentPayments: [{ ...check, amount: 0 }, credit] }),
    );
    expect(m.payments[0]).toMatchObject({
      what: "Check · 1042 · Invoice INV-1001 · Moved to credit",
      amount: "$0.00",
    });
    expect(m.payments[1].what).not.toContain("Moved to credit");
  });

  it("notes when the payments list was cut", () => {
    const m = buildAccountStatementPdfModel(statement({ recentPaymentsTruncated: true }));
    expect(m.paymentsNote).toBe("The latest 2 payments are shown.");
    expect(buildAccountStatementPdfModel(statement()).paymentsNote).toBeNull();
  });
});

describe("PD3: nothing internal reaches the page", () => {
  it("prints methods as words, with no stored code, draft or To collect text", () => {
    const withTag = statement({
      openInvoices: [invoice(1, { toCollect: { kind: "COLLECT" } as any })],
    });
    const text = allText(withTag);
    expect(text).toContain("Check · 1042 · Invoice INV-1001");
    expect(text).toContain("Credit memo · Invoice INV-1002");
    expect(text).not.toMatch(/CREDIT_NOTE|CHECK|ADVANCE|CREDIT_CARD|DRAFT/);
    expect(text).not.toMatch(/to collect/i);
  });

  it("never prints an unknown future method's code", () => {
    expect(methodWords("SOMETHING_NEW")).toBe("Payment");
    expect(methodWords("ACH")).toBe("Bank transfer");
    expect(methodWords("ZELLE")).toBe("Zelle");
  });

  it("W-2539: prints an OTHER payment as Other, as the invoice and the monthly statement do", () => {
    const s = statement();
    s.recentPayments = [{ ...s.recentPayments[0], method: "OTHER", reference: null }];
    expect(buildAccountStatementPdfModel(s).payments[0].what).toBe("Other · Invoice INV-1001");
  });

  it("W-2539: the document words match the shared payment labels, except ACH (intended)", () => {
    const differ = Object.entries(PAYMENT_METHOD_LABELS)
      .filter(([method, label]) => methodWords(method) !== label)
      .map(([method, label]) => [method, methodWords(method), label]);
    expect(differ).toEqual([["ACH", "Bank transfer", "ACH / bank transfer"]]);
  });
});

describe("SA-1164 D3d: the page says Not sent yet on a delivered, unsent invoice", () => {
  it("prints the label from notSentYet and nowhere else", () => {
    const m = buildAccountStatementPdfModel(
      statement({ openInvoices: [invoice(1), invoice(2, { notSentYet: true })] }),
    );
    expect(m.invoices.map((r) => r.notSent)).toEqual([null, "Not sent yet"]);
    const source = readFileSync(join(__dirname, "account-statement-pdf-template.tsx"), "utf8");
    expect(source).toMatch(/row.notSent/);
  });

  it("F1: a not-sent row prints no late text, even if the read carried days late", () => {
    const m = buildAccountStatementPdfModel(
      statement({ openInvoices: [invoice(1, { notSentYet: true, daysLate: 30 })] }),
    );
    expect(m.invoices[0]).toMatchObject({ notSent: "Not sent yet", late: null });
  });
});

describe("PD4: a long statement wraps and the foot stays whole at the end", () => {
  const source = readFileSync(join(__dirname, "account-statement-pdf-template.tsx"), "utf8");

  it("the model keeps all 150 rows (nothing is capped for print)", () => {
    const rows = Array.from({ length: 150 }, (_, i) => invoice(i));
    expect(buildAccountStatementPdfModel(statement({ openInvoices: rows })).invoices).toHaveLength(
      150,
    );
  });

  it("every row and the foot are unbreakable blocks, and the foot is the last block before the page footer", () => {
    // every table row View carries wrap={false}
    // (the one `Row` piece carries wrap={false}: read its own body, up to its closing paren)
    const rowBody = source.match(/const Row = \([^]*?\n {2}\);/)?.[0] ?? "";
    expect(rowBody).toContain("<View wrap={false}");
    const rowViews = source.match(/<Row\s+key=\{[^}]+\}/g) ?? [];
    expect(rowViews.length).toBeGreaterThanOrEqual(3);
    // the foot: an unbreakable totals block that sits directly before the fixed page footer
    const tail = source.slice(source.lastIndexOf("The foot:"));
    expect(tail).toMatch(/<View style=\{styles\.totalsWrapper\} wrap=\{false\}>/);
    expect(tail.indexOf("m.foot.label")).toBeGreaterThan(-1);
    expect(tail.indexOf("<StatementFooter")).toBeGreaterThan(tail.indexOf("m.foot.value"));
    expect(tail.indexOf("m.payments")).toBe(-1);
    expect(tail.indexOf("m.credits")).toBe(-1);
  });
});

describe("service: PD2 letterhead fallback, the current key, PD5 the monthly key", () => {
  const TENANT_CONFIG = {
    businessName: "Acme Wholesale",
    addressLine1: "1 Main St",
    addressLine2: null,
    city: "Dallas",
    state: "TX",
    zip: "75001",
    country: null,
    phone: "555-0100",
    website: null,
    customerEmail: null,
    primaryColor: null,
    logoKey: "logos/acme.png",
  };
  const setup = (remittance: Record<string, string> = {}) => {
    mockRendered = [];
    const prisma = createMockPrisma() as any;
    prisma.getTenantId = jest.fn().mockReturnValue("t1");
    prisma.forTenant = jest.fn().mockReturnValue(prisma);
    prisma.customer.findFirst.mockResolvedValue({ id: "c1", businessName: "Buyer Co" });
    prisma.tenantConfig.findUnique.mockResolvedValue(TENANT_CONFIG);
    const storage = {
      download: jest.fn().mockRejectedValue(new Error("gone")),
      upload: jest.fn().mockResolvedValue(undefined),
      presignedUrl: jest.fn().mockResolvedValue("https://signed.example/x.pdf"),
    };
    const statements = { buildMonthlyStatement: jest.fn() };
    const systemConfig = { getRemittanceConfig: jest.fn().mockResolvedValue(remittance) };
    const service = new StatementPdfService(
      prisma,
      storage as any,
      statements as any,
      systemConfig as any,
    );
    return { prisma, storage, statements, systemConfig, service };
  };

  it("PD2: a logo that fails to load still renders, handing the template the tenant's name and address", async () => {
    mockBuild.mockResolvedValue(statement());
    const { service, storage } = setup();
    const url = await service.generateCurrent("c1");
    expect(url).toBe("https://signed.example/x.pdf");
    expect(storage.download).toHaveBeenCalledWith("logos/acme.png");
    expect(mockRendered).toHaveLength(1);
    const props = mockRendered[0].props;
    expect(props.tenant).toMatchObject({
      businessName: "Acme Wholesale",
      addressLine1: "1 Main St",
      city: "Dallas",
    });
    expect(props.tenant.logoDataUri).toBeUndefined();
    expect(props.statement.openBalance).toBe(160.5);
    // the customer's read: no staff-only keys on the page
    expect(mockBuild.mock.calls[0][2]).toEqual({ staff: false, now: expect.any(Date) });
  });

  it("W-3827: the printed statement reads the customer number", async () => {
    mockBuild.mockResolvedValue(statement());
    const { service, prisma } = setup();
    await service.generateCurrent("c1");
    expect(prisma.customer.findFirst.mock.calls[0][0].select).toMatchObject({
      customerNumber: true,
    });
  });

  it("PB4: generateCurrent hands the view to the page, which is drawn from it", async () => {
    mockBuild.mockResolvedValue(statement());
    const { service } = setup();
    const view = viewOf("status", [["unpaid", [vrow()]]]);
    await service.generateCurrent("c1", view);
    expect(mockRendered[0].props.view).toBe(view);
  });

  it("stores the current statement at its own key and returns the signed URL", async () => {
    mockBuild.mockResolvedValue(statement());
    const { service, storage } = setup();
    await service.generateCurrent("c1");
    const [key, , mime] = storage.upload.mock.calls[0];
    expect(key).toBe("statement-pdfs/c1/current.pdf");
    expect(mime).toBe("application/pdf");
    expect(storage.presignedUrl).toHaveBeenCalledWith("statement-pdfs/c1/current.pdf");
  });

  it("E1/E12 (PR-4): renderCurrent draws the statement it is handed, stamped with the one clock, and stores nothing", async () => {
    const s = statement();
    const { service, storage } = setup();
    const now = new Date("2026-11-01T04:30:00.000Z");
    const tenant = await service.loadTenant();
    const pdf = await service.renderCurrent(s, tenant, now);
    expect(pdf.toString()).toBe("%PDF-test");
    expect(mockRendered[0].props.statement).toBe(s);
    expect(mockRendered[0].props.generatedAt).toBe(now);
    expect(tenant?.businessName).toBe("Acme Wholesale");
    expect(storage.upload).not.toHaveBeenCalled();
  });

  it("generateCurrent reads and stamps the page with one clock", async () => {
    mockBuild.mockClear();
    mockBuild.mockResolvedValue(statement());
    const { service } = setup();
    await service.generateCurrent("c1");
    expect(mockBuild.mock.calls[0][2].now).toBeInstanceOf(Date);
    expect(mockRendered[0].props.generatedAt).toBe(mockBuild.mock.calls[0][2].now);
  });

  it("404s on a customer that is not this tenant's, before any render", async () => {
    const { service, prisma } = setup();
    prisma.customer.findFirst.mockResolvedValue(null);
    await expect(service.generateCurrent("nope")).rejects.toThrow("Customer not found");
    expect(mockRendered).toHaveLength(0);
  });

  describe("W-1475 S4a (T19, PDF half): How to pay prints on every statement PDF when a field is set", () => {
    const REMIT = { payToName: "Acme Foods LLC", achInstructions: "ACH to 000111" };
    const ROWS = [
      { field: "payToName", label: "Pay to", value: "Acme Foods LLC" },
      { field: "achInstructions", label: "ACH instructions", value: "ACH to 000111" },
    ];

    it("the open-balance PDF hands the template the rows [no How to pay at master]", async () => {
      mockBuild.mockResolvedValue(statement());
      const { service, systemConfig } = setup(REMIT);
      await service.generateCurrent("c1");
      expect(mockRendered[0].props.tenant.howToPay).toEqual(ROWS);
      expect(systemConfig.getRemittanceConfig).toHaveBeenCalledTimes(1);
    });

    it("the month PDF hands the template the same rows [absent]", async () => {
      const { service, statements } = setup(REMIT);
      statements.buildMonthlyStatement.mockResolvedValue({ closing: 100 });
      await service.generateAndUpload("c1", "2026-10");
      expect(mockRendered[0].props.tenant.howToPay).toEqual(ROWS);
    });

    it("the emailed PDF (loadTenant then renderCurrent) carries the same rows [absent]", async () => {
      const { service } = setup(REMIT);
      const tenant = await service.loadTenant();
      await service.renderCurrent(statement(), tenant, new Date("2026-11-01T04:30:00.000Z"));
      expect(mockRendered[0].props.tenant.howToPay).toEqual(ROWS);
    });

    it("nothing set → no rows, so no heading prints", async () => {
      mockBuild.mockResolvedValue(statement());
      const { service } = setup({});
      await service.generateCurrent("c1");
      expect(mockRendered[0].props.tenant.howToPay).toEqual([]);
    });

    it("no tenant → no remittance read and no letterhead, as before", async () => {
      const { service, prisma, systemConfig } = setup(REMIT);
      prisma.getTenantId.mockReturnValue(null);
      expect(await service.loadTenant()).toBeNull();
      expect(systemConfig.getRemittanceConfig).not.toHaveBeenCalled();
    });

    it("both templates print the shared block from the tenant's rows, before the page footer", () => {
      for (const file of [
        join(__dirname, "account-statement-pdf-template.tsx"),
        join(__dirname, "..", "buyer", "statement-pdf-template.tsx"),
      ]) {
        const src = readFileSync(file, "utf8");
        expect({ file, block: /<PdfHowToPay\s+rows=\{tenant\?\.howToPay\b/.test(src) }).toEqual({
          file,
          block: true,
        });
        expect(src.indexOf("<PdfHowToPay")).toBeLessThan(src.indexOf("<StatementFooter"));
      }
    });

    it("the block: heading 'How to pay', nothing when there are no rows, an unlabelled row prints its value alone", () => {
      const src = readFileSync(join(__dirname, "..", "common", "pdf-how-to-pay.tsx"), "utf8");
      expect(src).toMatch(/>\s*How to pay\s*</);
      expect(src).toMatch(/if \(!rows\?\.length\) return null;/);
      expect(src).toMatch(/row\.label \?/);
      expect(src).not.toMatch(/dangerouslySetInnerHTML|innerHTML/);
    });
  });

  it("PD5: the monthly PDF is stored under its own, unchanged key", async () => {
    const { service, storage, statements } = setup();
    statements.buildMonthlyStatement.mockResolvedValue({ closing: 100 });
    const url = await service.generateAndUpload("c1", "2026-10");
    expect(url).toBe("https://signed.example/x.pdf");
    expect(storage.upload.mock.calls[0][0]).toBe("statement-pdfs/c1/2026-10.pdf");
    expect(statements.buildMonthlyStatement).toHaveBeenCalledWith("c1", "2026-10");
  });
});

// ─── W-1475 PR-B: the sections the statement prints (OPEN statement; ACTIVITY and the ledger are PR-A2) ──────────────
import { STATEMENT_SECTION_KEYS } from "@routeflow/pricing";
import type { StatementOpenView, StatementView, StatementViewRow } from "./statement-view";
import { sectionTitle } from "./account-statement-pdf-model";
import { resolveStatementWindow } from "./statement-window";
import { receivablesAtCut } from "../receivables/receivables-reader";

const vrow = (
  over: Partial<StatementViewRow> & { paidShown?: number; overpaid?: number } = {},
): StatementViewRow & {
  paidShown: number;
  overpaid: number;
} => ({
  invoiceId: "i1",
  invoiceNumber: "INV-1001",
  kind: "OWED",
  issueDay: "2026-09-01",
  dueDay: "2026-09-15",
  total: 100,
  paid: 0,
  balance: 100,
  daysPastDue: 0,
  paidShown: 0,
  overpaid: 0,
  ...over,
});
const viewOf = (
  grouping: "status" | "aging",
  sections: Array<[string, ReturnType<typeof vrow>[]]>,
  over: Partial<StatementOpenView> = {},
): StatementOpenView => ({
  kind: "OPEN",
  asOf: "2026-10-31",
  grouping,
  sections: sections.map(([key, rows]) => ({
    key: key as any,
    rows,
    totals: {
      original: rows.reduce((a, r) => a + r.total, 0),
      paid: rows.reduce((a, r) => a + r.paidShown, 0),
      remaining: rows.reduce((a, r) => a + r.balance, 0),
    },
  })),
  totalDue: sections.reduce((a, [, rows]) => a + rows.reduce((b, r) => b + r.balance, 0), 0),
  overdue: 0,
  overpaid: 0,
  ...over,
});

describe("PB1: section names are SA-C's (C1), for every key of both groupings", () => {
  it("status: Unpaid, Partly paid, Not sent yet, Paid, Open from before {from}", () => {
    expect(STATEMENT_SECTION_KEYS.status.map((k) => sectionTitle(k, "2026-10-01"))).toEqual([
      "Unpaid",
      "Partly paid",
      "Not sent yet",
      "Paid",
      "Open from before Oct 1, 2026",
    ]);
  });
  it("aging: Current, 1-30 days, 31-60 days, 61-90 days, Over 90 days, Not sent yet, Paid", () => {
    expect(STATEMENT_SECTION_KEYS.aging.map((k) => sectionTitle(k))).toEqual([
      "Current",
      "1-30 days",
      "31-60 days",
      "61-90 days",
      "Over 90 days",
      "Not sent yet",
      "Paid",
    ]);
  });
});

describe("PB2: the model prints the view's sections, never its own sums", () => {
  it("a delivered draft prints under 'Not sent yet', with its own '{Section} total' and no late words", () => {
    const draft = vrow({
      invoiceId: "d1",
      invoiceNumber: "INV-2002",
      kind: "DELIVERED_NOT_INVOICED",
      total: 40,
      balance: 40,
      daysPastDue: 0,
    });
    const v = viewOf(
      "status",
      [
        ["unpaid", [vrow({ daysPastDue: 12 })]],
        ["not_sent", [draft]],
      ],
      { overdue: 100 },
    );
    const m = buildAccountStatementPdfModel(statement(), v);
    expect(m.sections?.map((s) => s.title)).toEqual(["Unpaid", "Not sent yet"]);
    const ns = m.sections![1];
    expect(ns.totalLabel).toBe("Not sent yet total");
    expect(ns.total).toEqual({ original: "$40.00", paid: "$0.00", remaining: "$40.00" });
    expect(ns.rows[0]).toMatchObject({ invoice: "INV-2002", late: null, unpaid: "$40.00" });
    expect(m.sections![0].rows[0].late).toBe("12 days late");
  });
  it("Balance due is the view's total (bold first line and the foot); Overdue only when above 0", () => {
    const v = viewOf(
      "aging",
      [
        ["current", [vrow()]],
        ["b2", [vrow({ invoiceId: "i2", balance: 60, total: 60 })]],
      ],
      { overdue: 60 },
    );
    const m = buildAccountStatementPdfModel(statement(), v);
    expect(m.summary.slice(0, 2)).toEqual([
      { label: "Balance due", value: "$160.00", tone: "danger" },
      { label: "Overdue", value: "$60.00", tone: "danger" },
    ]);
    expect(m.foot).toEqual({ label: "Balance due", value: "$160.00" });
    expect(m.sections!.map((s) => s.title)).toEqual(["Current", "31-60 days"]);
  });
  it("PB2c: a sectioned page never prints 'After credit' or a net figure, credit or not", () => {
    const v = viewOf("status", [["unpaid", [vrow()]]]);
    const m = buildAccountStatementPdfModel(statement({ creditAvailable: 30, afterCredit: 70 }), v);
    const words = m.summary.map((l) => `${l.label} ${l.value}`).join(" | ");
    expect(words).not.toContain("After credit");
    expect(words).not.toContain("$70.00");
    expect(m.summary[0]).toEqual({ label: "Balance due", value: "$100.00", tone: "danger" });
  });
  it("PB2d: a past day keeps the credit block at today's date, and Balance due is not netted by it", () => {
    const v = viewOf("status", [["unpaid", [vrow()]]], { asOf: "2026-10-15" });
    const m = buildAccountStatementPdfModel(statement({ creditAvailable: 30 }), v);
    expect(m.summary).toEqual([
      { label: "Balance due", value: "$100.00", tone: "danger" },
      { label: "Credit on account on Oct 31, 2026", value: "$30.00", tone: "success" },
    ]);
    const none = buildAccountStatementPdfModel(statement({ creditAvailable: 0 }), v);
    expect(none.summary.map((l) => l.label)).toEqual(["Balance due"]);
  });
  it("PB2e: a payment taken after the past day is not in the row: as-of paid and unpaid, with the note", () => {
    // today's read says $50.00 paid; the view is as of Oct 15, before that payment
    const v = viewOf("status", [["unpaid", [vrow({ total: 120, balance: 120, paid: 0 })]]], {
      asOf: "2026-10-15",
    });
    const today = statement({
      openInvoices: [{ ...statement().openInvoices[0], total: 120, paid: 50, unpaid: 70 }],
    });
    const m = buildAccountStatementPdfModel(today, v);
    expect(m.sections![0].rows[0]).toMatchObject({ paid: "$0.00", unpaid: "$120.00" });
    expect(m.pastNote).toBe(
      "Payments are counted through Oct 15, 2026. Invoice totals are shown as they are today.",
    );
  });
  it("PB2f: an invoice edited after the day shows today's total; paid counts only payments up to the day", () => {
    // the invoice was $100.00 on Oct 15 and is $120.00 today; $30.00 was paid by the 15th, more later
    const v = viewOf(
      "status",
      [["partly_paid", [vrow({ total: 120, paid: 30, paidShown: 30, balance: 90 })]]],
      { asOf: "2026-10-15" },
    );
    const m = buildAccountStatementPdfModel(statement(), v);
    expect(m.sections![0].rows[0]).toMatchObject({
      total: "$120.00",
      paid: "$30.00",
      unpaid: "$90.00",
    });
    expect(m.pastNote).toBe(
      "Payments are counted through Oct 15, 2026. Invoice totals are shown as they are today.",
    );
  });
  it("PB2g: a payment made on the end date is counted (the cut is the midnight that ends that day)", () => {
    const win = resolveStatementWindow(
      "America/Chicago",
      { asOf: "2026-10-15" },
      new Date("2026-12-08T18:00:00.000Z"),
    );
    const cut = receivablesAtCut(win.end, "America/Chicago");
    const lateOnTheDay = new Date("2026-10-16T04:30:00.000Z"); // Oct 15, 23:30 in Chicago
    const nextMorning = new Date("2026-10-16T05:30:00.000Z"); // Oct 16, 00:30 in Chicago
    expect(lateOnTheDay.getTime()).toBeLessThan(cut.at.getTime());
    expect(nextMorning.getTime()).toBeGreaterThanOrEqual(cut.at.getTime());
  });
  it("no view: the old open-invoices page, unchanged", () => {
    const m = buildAccountStatementPdfModel(statement());
    expect(m.sections).toBeNull();
    expect(m.foot.label).toBe("Open balance");
  });
  it("a past day: payments and credits (today's) are left off and the C7 footnote names the day", () => {
    const v = viewOf("status", [["unpaid", [vrow()]]], { asOf: "2026-10-15" });
    const m = buildAccountStatementPdfModel(statement(), v);
    expect(m.payments).toEqual([]);
    // SA-C (deferred from PR-B): the credit detail rows stay on a past page, today's, never netted from any figure
    expect(m.credits.map((c) => c.what)).toEqual(["Credit memo · CN-7 · Damaged goods"]);
    expect(m.pastNote).toBe(
      "Payments are counted through Oct 15, 2026. Invoice totals are shown as they are today.",
    );
    expect(m.asOfLabel).toBe("As of Oct 15, 2026");
    expect(
      buildAccountStatementPdfModel(statement(), viewOf("status", [["unpaid", [vrow()]]])).pastNote,
    ).toBeNull();
  });
});

describe("PB3: the template prints the sections (layout pinned from source)", () => {
  const src = readFileSync(join(__dirname, "account-statement-pdf-template.tsx"), "utf8");
  it("loops the model's sections with a total row, and takes the view as a prop", () => {
    expect(src).toContain("m.sections");
    expect(src).toContain("totalLabel");
    expect(src).toMatch(/view\??:\s*StatementView/);
  });
  it("PB3b: the past-day note sits under the summary and above the first section", () => {
    const summary = src.indexOf("m.summary.map");
    const note = src.indexOf("m.pastNote");
    const first = src.indexOf("m.sections ?");
    expect(summary).toBeGreaterThan(-1);
    expect(note).toBeGreaterThan(summary);
    expect(first).toBeGreaterThan(note);
  });
});

// ─── W-1989 (PR-A2): the activity statement's page, and the deferred SA-C credit words ───────────────────────────────
describe("W-1989: SA-C credit words on a sectioned page", () => {
  it("today's page says 'Credit on account on {today}' and 'Not taken off the balance due.' under the credit block", () => {
    const v = viewOf("status", [["unpaid", [vrow()]]]);
    const m = buildAccountStatementPdfModel(statement({ creditAvailable: 30 }), v);
    expect(m.summary[1]).toEqual({
      label: "Credit on account on Oct 31, 2026",
      value: "$30.00",
      tone: "success",
    });
    expect(m.creditNote).toBe("Not taken off the balance due.");
    expect(m.summary[0].value).toBe("$100.00"); // never netted
  });
  it("no credit: no credit line and no note; the old page (no view) keeps 'Credit available' and no note", () => {
    const v = viewOf("status", [["unpaid", [vrow()]]]);
    expect(
      buildAccountStatementPdfModel(statement({ creditAvailable: 0 }), v).creditNote,
    ).toBeNull();
    const old = buildAccountStatementPdfModel(statement({ creditAvailable: 30 }));
    expect(old.creditNote).toBeNull();
    expect(old.summary.map((l) => l.label)).toContain("Credit available");
  });
});

describe("W-1989: the activity page", () => {
  const line = (over: Record<string, unknown>) => ({
    invoiceId: "i1",
    invoiceNumber: "INV-1001",
    kind: "invoice",
    amount: 50,
    day: "2026-10-05",
    signed: 50,
    balance: 150,
    ...over,
  });
  const activity = (over: Record<string, unknown> = {}): StatementView =>
    ({
      kind: "ACTIVITY",
      from: "2026-10-01",
      to: "2026-10-31",
      grouping: "status",
      sections: [
        {
          key: "open_before",
          rows: [vrow({ balance: 100 })],
          totals: { original: 100, paid: 0, remaining: 100 },
        },
      ],
      totalDue: 100,
      overdue: 0,
      overpaid: 0,
      ledger: {
        opening: 100,
        charges: 50,
        payments: 50,
        credits: 0,
        adjustments: { returnedPayments: 0, writtenOff: 0, writeOffsTakenBack: 0, overpaid: 0 },
        closing: 100,
        lines: [
          line({}),
          line({
            kind: "payment",
            method: "CHECK",
            reference: "1042",
            day: "2026-10-20",
            amount: 50,
            signed: -50,
            balance: 100,
          }),
        ],
      },
      ...over,
    }) as StatementView;

  it("prints the period, the opening and closing lines and every dated line with its running balance", () => {
    const m = buildAccountStatementPdfModel(statement(), activity());
    expect(m.asOfLabel).toBe("Statement period: Oct 1, 2026 to Oct 31, 2026");
    expect(m.title).toContain("Statement for Oct 1, 2026 to Oct 31, 2026");
    expect(m.ledger).toEqual({
      opening: { label: "Opening balance on Oct 1, 2026", value: "$100.00" },
      rows: [
        expect.objectContaining({
          date: "Oct 5, 2026",
          what: "Invoice #INV-1001",
          amount: "$50.00",
          balance: "$150.00",
        }),
        expect.objectContaining({
          date: "Oct 20, 2026",
          what: "Payment · Check · 1042 · INV-1001",
          amount: "-$50.00",
          balance: "$100.00",
        }),
      ],
      closing: { label: "Closing balance on Oct 31, 2026", value: "$100.00" },
    });
    expect(m.foot).toEqual({ label: "Balance due", value: "$100.00" });
    expect(m.sections![0].title).toBe("Open from before Oct 1, 2026");
  });

  it("SA-C words for the other lines, and no 'Paid in the last 30 days' list on a period", () => {
    const v = activity();
    (v as any).ledger.lines = [
      line({ kind: "credit", method: "CREDIT_NOTE", signed: -10 }),
      line({ kind: "returned_payment", signed: 10 }),
      line({ kind: "written_off", signed: -5 }),
      line({ kind: "write_off_taken_back", signed: 5 }),
      line({ kind: "marked_paid", signed: -4 }),
      line({ kind: "overpaid", signed: 3 }),
    ];
    const m = buildAccountStatementPdfModel(statement(), v);
    expect(m.ledger!.rows.map((r) => r.what)).toEqual([
      "Credit applied · INV-1001",
      "Returned payment · INV-1001",
      "Written off · INV-1001",
      "Write-off taken back · INV-1001",
      "Marked paid · INV-1001",
      "Overpaid on INV-1001",
    ]);
    expect(m.payments).toEqual([]);
  });

  it("W-2591: a payment line moved whole to credit says so, at $0.00 with no minus", () => {
    const v = activity();
    (v as any).ledger.lines = [
      line({ kind: "payment", method: "CHECK", reference: "1042", signed: -0 }),
      line({ kind: "payment", method: "CHECK", reference: "1043", signed: -30 }),
    ];
    const rows = buildAccountStatementPdfModel(statement(), v).ledger!.rows;
    expect(rows.map((r) => [r.what, r.amount])).toEqual([
      ["Payment · Check · 1042 · INV-1001 · Moved to credit", "$0.00"],
      ["Payment · Check · 1043 · INV-1001", "-$30.00"],
    ]);
  });

  it("C1: the settled section of a period reads 'Paid in this period' under the aging grouping, 'Paid' under status", () => {
    const paidSec = {
      key: "paid",
      rows: [vrow({ balance: 0 })],
      totals: { original: 50, paid: 50, remaining: 0 },
    };
    const titles = (grouping: string) =>
      buildAccountStatementPdfModel(
        statement(),
        activity({ grouping, sections: [paidSec] }),
      ).sections!.map((s) => s.title);
    expect(titles("aging")).toEqual(["Paid in this period"]);
    expect(titles("status")).toEqual(["Paid"]);
  });

  it("a period that ended before today carries the footnote; one that ends today does not", () => {
    const before = buildAccountStatementPdfModel(statement({ asOf: "2026-12-01" }), activity());
    expect(before.pastNote).toBe("Amounts show invoices as they are today.");
    const today = buildAccountStatementPdfModel(statement({ asOf: "2026-10-31" }), activity());
    expect(today.pastNote).toBeNull();
  });
});
