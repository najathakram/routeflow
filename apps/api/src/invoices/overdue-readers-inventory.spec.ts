/**
 * SA-770 (ACTION-ITEMS row 294) — the class pin: "overdue" means a balance is due, so every SQL/ORM
 * reader that selects rows by an OVERDUE CUTOFF (`overdueCutoff(...)`, `dueDate: { lt ... }`,
 * `"dueDate" < ...`) must either go through the one SQL predicate in `invoice-balance-sql.ts` or be
 * listed here with the reason it is already balance-aware / not an invoice reader. A NEW overdue reader
 * that is on neither list fails this spec, instead of re-opening the bug (an overpaid or exactly-paid
 * invoice listed as overdue).
 *
 * Source scan, comments excluded; `*.spec.ts` skipped. Paths are relative to apps/api/src.
 */
jest.mock("@anthropic-ai/sdk", () => ({ __esModule: true, default: jest.fn() }));
jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../vendor-bills/vendor-bills.service", () => ({ VendorBillsService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import * as fs from "fs";
import * as path from "path";
import { BookkeepingService } from "../bookkeeping/bookkeeping.service";
import { CustomersService } from "../customers/customers.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { receivablesFromFindMany } from "../testing/receivables-raw-rows";

const SRC_ROOT = path.resolve(__dirname, "..");
const norm = (p: string) => path.relative(SRC_ROOT, p).split(path.sep).join("/");

/** Files that read through the shared predicate — each MUST import `invoice-balance-sql`. */
const USES_SQL_PREDICATE: Record<string, string> = {
  "bookkeeping/bookkeeping.service.ts": "getSummary overdueCount -> overdueInvoiceCount",
  "invoices/overdue-sweep.service.ts":
    "the hourly sweep -> markInvoicesOverdue / overdueInvoiceCount",
  // The list's status + due-day clauses are only the first stage: `applyOverdueBalanceFilter`
  // (called by InvoicesService.findAll) adds `id IN overdueInvoiceIds(...)`.
  "invoices/invoice-list-query.ts":
    "the list filter -> applyOverdueBalanceFilter -> overdueInvoiceIds; B1513 Due soon -> applyDueSoonBalanceFilter -> dueWindowInvoiceIds",
};

/**
 * Files whose balance / overdue classification is the ONE TS classifier (invoice-balance-classify.ts).
 * Each MUST import it (and carries no inline `total - sumConfirmed` copy of its own).
 */
const USES_CLASSIFIER: Record<string, string> = {
  "invoices/invoice-detail-read.ts": "detail read: balanceDue / isOverdue",
  "invoices/invoice-list.ts": "list enrichment (findAll, moved here from invoices.service.ts)",
  "orders/order-invoice-overdue.ts":
    "W-1995: the staff order card's per-invoice dueDate / balanceDue / isOverdue: classifyInvoiceBalance at the tenant-zone cutoff, as the detail and list",
  "invoices/invoice-email-payload.ts":
    "the invoice email's and the reminder's balance due: emailPaidBasis (confirmedBalance), the one copy since W-680 (it was inline in sendEmail/sendReminder)",
  "invoices/invoice-pdf.service.ts":
    "W-1470 PR-B: the PDF status badge's balanceDue / isOverdue, the one classifier at the tenant-zone cutoff, as the detail read",
  "invoices/invoice-kpi-summary.ts": "KPI tiles: per-invoice balance (confirmedBalance)",
  "customers/customer-statement.ts":
    "statement overdueAmount (row 309), buyer's and operator's: classifyInvoiceBalance in the statement's tenant zone, one zone lookup per statement. CLAMPED since SA-1078 PR-1 (it was the signed net, row 326): the statement's outstandingAmount (the open balance) is statementOutstandingAmount, a status-free running roundMoney sum of classifyInvoiceBalance(...).balanceDue over the open-balance set the caller passes (SA-1164 22:24Z; it equals summarizeOpenInvoices(...).unpaidTotal on issued rows), the sum of each open invoice's clamped balance, so an overpaid open invoice adds 0 and the rows add up to the total, and overdueAmount (also clamped) can no longer read above it; the ledger's per-invoice signed runningBalance is untouched",
  "customers/statement-due-soon.ts":
    "W-1467 staff statement dueSoon: open invoices with classifyInvoiceBalance(...).balanceDue > 0, not overdue at overdueCutoff, due in the next DUE_SOON_WINDOW_DAYS tenant days; roundMoney sum of the clamped balances",
  "customers/invoice-account-balance.ts":
    "SA-1197 invoice account block: This invoice is classifyInvoiceBalance(model, overdueCutoff).balanceDue, the Balance Due the document prints; Other unpaid invoices is customer-statement.ts's statementOutstandingAmount over the open-balance set, so the open balance is the statement's figure to the cent",
  "customers/account-statement.ts":
    "SA-1078 account statement: each open row's unpaid is classifyInvoiceBalance's clamped balanceDue; openBalance and overdue come from customer-statement.ts's statementOutstandingAmount / statementOverdueAmount, so the rows add up to the total",
  "bookkeeping/bookkeeping.service.ts":
    "receivables / aging / AR / per-customer balances: clamped confirmedBalance per invoice (row 310). SIGNED by design: the Receivable Summary's invoice rows (signedBalance, owner ruling 2026-10-11), the per-customer closingBalance (invoiced - received, the Dr/Cr net position) and recordPayment's capacity guard (totalOwed - alreadyPaid)",
  "buyer/buyer.controller.ts":
    "getAnalytics: overdue / unpaid counts + BALANCE total (SA-770 r-note)",
  "buyer/buyer-dashboard.service.ts":
    "dashboard unpaid strip: BALANCE count + total (SA-770 r-note)",
};

/** Files that select by an overdue cutoff but are NOT a raw invoice-status reader, or already net the balance. */
const OTHER_READERS: Record<string, string> = {
  "common/calendar-date.ts": "defines overdueCutoff / isOverdue (the date rule itself)",
  "platform-admin/rf-invoices.service.ts":
    "RouteFlow's own platform invoices (a different table, RfInvoice); not tenant AR",
  "invoices/invoice-balance-sql.ts": "the predicate itself",
  "customers/customers.service.ts":
    "advance-apply status write: OVERDUE only when newPaid == 0 (already balance-aware); the statements moved to customer-statement.ts",
  "authorizations/licence-validity.ts":
    "licence expiry day-grace: applies the same date rule to a licence's expiry date, not to an invoice (no balance involved)",
  "legacy-import/post/opening-post-plan.ts":
    "IF-3b dry run: counts staged open items (not invoices) due before today, to say how many will be Overdue on posting",
};

/**
 * Reviewed-known TS readers that still net a gross figure or classify by status + date. NOT changed in
 * SA-770 (the buyer ones need an SA ruling on gross vs balance). Each one is a follow-up that must land
 * with P-3: clamp with max(0, ...) or move onto one shared overdue rule.
 */
const FOLLOW_UP_READERS: Record<string, string> = {
  "import/import-payment-status.ts":
    "Zoho import status rule: OVERDUE only when nothing is confirmed-paid, paid >= total is PAID (already balance-aware)",
};

/**
 * Readers whose overdue FIGURE sums a per-invoice balance: each contribution is clamped at max(0,
 * roundMoney(balance)), so an overpaid open invoice can never make the figure negative (the selection of
 * which invoices count is unchanged). The spec asserts the clamp is still in the source.
 */
const BALANCE_CLAMPED: Record<string, { clamp: RegExp; reason: string; method?: string }> = {
  // SA-1551 R2: bookkeeping's per-customer `overdue` (and every aging figure) sums the reader's clamped row balance
  "receivables/receivables-reader.ts": {
    clamp: /\bbalance: confirmedBalance\(total, /g,
    reason:
      "each row's balance is confirmedBalance (clamped at 0); every receivables figure sums those rows",
  },
};

/** The source of ONE method (from `async name(` to the next `async` member), comments excluded. */
function methodSource(src: string, name: string): string {
  const start = src.indexOf(`async ${name}(`);
  if (start < 0) throw new Error(`method ${name} not found`);
  const next = src.indexOf("\n  async ", start + 10);
  return src.slice(start, next < 0 ? undefined : next);
}

/** Bookkeeping readers that still compute a per-invoice balance themselves: each must call confirmedBalance. */
const BOOKKEEPING_BALANCE_READERS = ["getInvoiceDetailsReport", "getBadDebtsReport"];

/**
 * SA-1551 R2: the bookkeeping readers that moved to the one receivables reader (its rows carry the clamped
 * confirmedBalance). Each calls readReceivables and computes no balance of its own; the class pin is
 * receivables/receivables-readers.inventory.spec.ts.
 */
const BOOKKEEPING_RECEIVABLES_READERS = [
  "getSummary",
  "getMobileDashboard",
  "getFinanceDashboard",
  "getArAgingInvoices",
  "getCustomerBalanceSummary",
  "getArAgingDetails",
];

/**
 * OWNER RULING 2026-10-11: the Receivable Summary report (and ONLY that report) shows an overpayment as a
 * NEGATIVE invoice-row balance via `signedBalance`. It is the one reader that uses it, and it no longer
 * calls confirmedBalance (so it is deliberately NOT in BOOKKEEPING_BALANCE_READERS).
 */
const SIGNED_BALANCE_READER = "getReceivableSummary";

const CUTOFF_READER = [
  /\boverdueCutoff\s*\(/,
  /\bdueDate["']?\s*[:=]\s*\{\s*lte?\b/,
  /["']dueDate["']\s*<=?\s/,
  // The TS readers: a due date compared in JS, and an overdue figure accumulated per row.
  /\bdueDate\s*<=?\s/,
  /new Date\([^)]*dueDate[^)]*\)\s*<=?\s/,
  /\boverdue\s*\+=/,
];

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules") walk(full, out);
    } else if (e.name.endsWith(".ts") && !e.name.endsWith(".spec.ts")) out.push(full);
  }
  return out;
}

describe("SA-770 — every overdue-cutoff reader is balance-aware or accounted for", () => {
  const readers = walk(SRC_ROOT)
    .filter((f) => {
      const src = stripComments(fs.readFileSync(f, "utf8"));
      return CUTOFF_READER.some((re) => re.test(src));
    })
    .map(norm)
    .sort();

  it("finds the known readers (the scan itself works)", () => {
    expect(readers).toEqual(
      expect.arrayContaining([
        ...Object.keys(USES_SQL_PREDICATE),
        "invoices/invoice-kpi-summary.ts",
      ]),
    );
  });

  it("no overdue-cutoff reader is outside the two lists", () => {
    const known = new Set([
      ...Object.keys(USES_SQL_PREDICATE),
      ...Object.keys(OTHER_READERS),
      ...Object.keys(FOLLOW_UP_READERS),
      ...Object.keys(BALANCE_CLAMPED),
      ...Object.keys(USES_CLASSIFIER),
    ]);
    const unknown = readers.filter((f) => !known.has(f));
    expect(unknown).toEqual([]); // route it through invoice-balance-sql.ts, or list it with a reason
  });

  it.each(Object.keys({ ...OTHER_READERS, ...FOLLOW_UP_READERS }))(
    "%s (listed with a reason) still exists",
    (rel) => {
      expect(fs.existsSync(path.join(SRC_ROOT, rel))).toBe(true);
    },
  );

  it.each(Object.entries(BALANCE_CLAMPED))("%s clamps its overdue contributions at 0", (rel, c) => {
    const whole = stripComments(fs.readFileSync(path.join(SRC_ROOT, rel), "utf8"));
    // pinned to the overdue site's own method when one is named, not to any call in the file
    const src = c.method ? methodSource(whole, c.method) : whole;
    expect(src.match(c.clamp)?.length ?? 0).toBeGreaterThanOrEqual(1);
    // the raw, unclamped accumulations are gone
    expect(src).not.toMatch(/overdue\s*\+=\s*bal\b/);
  });

  it.each(BOOKKEEPING_RECEIVABLES_READERS)(
    "bookkeeping %s reads balances through readReceivables (no balance of its own)",
    (name) => {
      const src = stripComments(
        fs.readFileSync(path.join(SRC_ROOT, "bookkeeping/bookkeeping.service.ts"), "utf8"),
      );
      const body = methodSource(src, name);
      expect(body).toMatch(/\breadReceivables\(/);
      expect(body).not.toMatch(/\b(confirmedBalance|signedBalance)\(/);
      expect(body).not.toMatch(
        /Number\((inv|i|invoice)\.total\)\s*-\s*(paid|inv\.payments|sumConfirmed)/,
      );
    },
  );

  it.each(BOOKKEEPING_BALANCE_READERS)(
    "bookkeeping %s computes its balance through confirmedBalance (no inline total - paid)",
    (name) => {
      const src = stripComments(
        fs.readFileSync(path.join(SRC_ROOT, "bookkeeping/bookkeeping.service.ts"), "utf8"),
      );
      const body = methodSource(src, name);
      expect(body).toMatch(/\bconfirmedBalance\(/);
      expect(body).not.toMatch(
        /Number\((inv|i|invoice)\.total\)\s*-\s*(paid|inv\.payments|sumConfirmed)/,
      );
    },
  );

  // OWNER RULING 2026-10-11 — signed (unclamped) balance is a Receivable-Summary-only exception to row 310.
  describe("signedBalance is the Receivable Summary's alone (owner ruling 2026-10-11)", () => {
    const bookkeeping = () =>
      stripComments(
        fs.readFileSync(path.join(SRC_ROOT, "bookkeeping/bookkeeping.service.ts"), "utf8"),
      );

    it(`${SIGNED_BALANCE_READER} computes its invoice-row balance through signedBalance`, () => {
      const body = methodSource(bookkeeping(), SIGNED_BALANCE_READER);
      expect(body).toMatch(/\bsignedBalance\(inv\.total, inv\.payments\)/);
      expect(body).not.toMatch(/\bconfirmedBalance\(/);
      expect(body).not.toMatch(
        /Number\((inv|i|invoice)\.total\)\s*-\s*(paid|inv\.payments|sumConfirmed)/,
      );
    });

    it.each(BOOKKEEPING_BALANCE_READERS)(
      "bookkeeping %s stays on the clamped confirmedBalance and never calls signedBalance (row 310)",
      (name) => {
        const body = methodSource(bookkeeping(), name);
        expect(body).toMatch(/\bconfirmedBalance\(/);
        expect(body).not.toMatch(/\bsignedBalance\b/);
      },
    );

    it("signedBalance appears in no other source file than its definition, bookkeeping.service.ts and the one reader", () => {
      const files = walk(SRC_ROOT)
        .filter((f) => /\bsignedBalance\b/.test(stripComments(fs.readFileSync(f, "utf8"))))
        .map(norm)
        .sort();
      // owner ruling 2026-10-11: Receivable Summary only; every other surface uses the clamped
      // confirmedBalance. A new reader of signedBalance needs a new owner ruling, not a quiet import.
      expect(files).toEqual([
        "bookkeeping/bookkeeping.service.ts",
        "invoices/invoice-balance-classify.ts",
      ]);
      // and inside bookkeeping.service.ts every use is in the one method
      const src = bookkeeping();
      const body = methodSource(src, SIGNED_BALANCE_READER);
      const total = src.match(/\bsignedBalance\(/g)?.length ?? 0;
      expect(total).toBe(body.match(/\bsignedBalance\(/g)?.length ?? -1);
      expect(total).toBe(1);
    });
  });

  // What each classifier user must actually CALL (an import alone proves nothing).
  const REQUIRED_CALL: Record<string, RegExp> = {
    "invoices/invoice-detail-read.ts": /\bclassifyInvoiceBalance\(/,
    "invoices/invoice-list.ts": /\bclassifyInvoiceBalance\(/,
    "orders/order-invoice-overdue.ts": /\bclassifyInvoiceBalance\(/,
    "invoices/invoice-pdf.service.ts": /\bclassifyInvoiceBalance\(/,
    "invoices/invoice-email-payload.ts": /\bconfirmedBalance\(/,
    "invoices/invoice-kpi-summary.ts": /\bclassifyInvoiceBalance\(/,
    "customers/customer-statement.ts": /\bclassifyInvoiceBalance\(/,
    "customers/statement-due-soon.ts": /\bclassifyInvoiceBalance\(/,
    "customers/account-statement.ts": /\bclassifyInvoiceBalance\(/,
    "customers/invoice-account-balance.ts": /\bclassifyInvoiceBalance\(/,
    "bookkeeping/bookkeeping.service.ts": /\bconfirmedBalance\(/,
    "buyer/buyer.controller.ts": /\bsummarizeOpenInvoices\(/,
    "buyer/buyer-dashboard.service.ts": /\bsummarizeOpenInvoices\(/,
  };

  it.each(Object.keys(USES_CLASSIFIER))("%s uses the one TS classifier", (rel) => {
    const src = stripComments(fs.readFileSync(path.join(SRC_ROOT, rel), "utf8"));
    expect(src).toMatch(/from\s+["'](\.\.?\/)+(invoices\/)?invoice-balance-classify["']/);
    expect(src).toMatch(REQUIRED_CALL[rel]);
    // the inline copies are gone: no hand-rolled `total - <paid>` balance in these readers
    expect(src).not.toMatch(
      /Number\((inv|i|invoice)\.total\)\s*-\s*(sumConfirmed|totalConfirmed|totalPaid|paidAmount|amountPaid|paid|(inv|i|invoice)\.payments)\b/,
    );
  });

  it.each(Object.keys(USES_SQL_PREDICATE))("%s imports the shared SQL predicate", (rel) => {
    const src = stripComments(fs.readFileSync(path.join(SRC_ROOT, rel), "utf8"));
    expect(src).toMatch(
      /from\s+["'](\.\.?\/)+(invoices\/)?invoice-balance-sql["']|from\s+["']\.\/invoice-balance-sql["']/,
    );
  });

  it("InvoicesService.findAll (invoice-list.ts) runs the balance stage after the status filter", () => {
    const src = stripComments(
      fs.readFileSync(path.join(SRC_ROOT, "invoices/invoice-list.ts"), "utf8"),
    );
    const status = src.indexOf("applyInvoiceStatusFilters(where, query, tz, user?.role)");
    const balance = src.indexOf("applyOverdueBalanceFilter(where, query");
    expect(status).toBeGreaterThan(-1);
    expect(balance).toBeGreaterThan(status);
  });
});

/** The BEHAVIOUR behind the source-shape pin: an overpaid open past-due invoice adds 0, never a negative. */
describe("SA-770 — BALANCE_CLAMPED readers behave (overpaid adds 0; a genuinely overdue invoice still counts)", () => {
  const PAST = new Date("2020-01-01T00:00:00.000Z");
  const overpaid = {
    id: "over",
    invoiceNumber: "OVER",
    customerId: "c1",
    status: "SENT",
    total: 100,
    dueDate: PAST,
    createdAt: PAST,
    payments: [{ amount: 110, status: "PAID", method: "CASH" }],
  };
  const owes = { ...overpaid, id: "owes", invoiceNumber: "OWES", total: 50, payments: [] };

  it("customers: both statement readers", async () => {
    const prisma = createMockPrisma();
    prisma.customer.findFirst.mockResolvedValue({ id: "c1", userId: "u1", businessName: "Acme" });
    prisma.creditNote.findMany.mockResolvedValue([]);
    prisma.advancePayment.findMany.mockResolvedValue([]);
    prisma.order.findMany.mockResolvedValue([]);
    const svc = Object.create(CustomersService.prototype) as CustomersService;
    Object.assign(svc as any, {
      prisma,
      findCustomerOrThrow: jest.fn().mockResolvedValue({ id: "c1" }),
    });
    for (const rows of [[overpaid], [overpaid, owes]]) {
      prisma.invoice.findMany.mockResolvedValue(rows);
      const want = rows.length === 1 ? 0 : 50;
      expect((await svc.getMyStatement({ sub: "u1" } as any)).overdueAmount).toBe(want);
      expect((await svc.getStatementForOperator("c1")).overdueAmount).toBe(want);
    }
  });

  // SA-1078 PR-1 (was row 326): the statement's outstandingAmount is the sum of each open invoice's
  // CLAMPED balance (see the USES_CLASSIFIER note on customers/customer-statement.ts): an overpaid open
  // invoice adds 0 (overpaid 100 - 110 = 0; with a 50 invoice owed = 50), like overdueAmount. It was the
  // signed net (-10 and 40), which the rows could not add up to.
  it("customers: outstandingAmount sums each open invoice's clamped balance (overpaid adds 0)", async () => {
    const prisma = createMockPrisma();
    prisma.customer.findFirst.mockResolvedValue({ id: "c1", userId: "u1", businessName: "Acme" });
    prisma.creditNote.findMany.mockResolvedValue([]);
    prisma.advancePayment.findMany.mockResolvedValue([]);
    prisma.order.findMany.mockResolvedValue([]);
    const svc = Object.create(CustomersService.prototype) as CustomersService;
    Object.assign(svc as any, {
      prisma,
      findCustomerOrThrow: jest.fn().mockResolvedValue({ id: "c1" }),
    });
    for (const [rows, want] of [
      [[overpaid], 0],
      [[overpaid, owes], 50],
    ] as const) {
      prisma.invoice.findMany.mockResolvedValue(rows);
      expect((await svc.getMyStatement({ sub: "u1" } as any)).outstandingAmount).toBe(want);
      expect((await svc.getStatementForOperator("c1")).outstandingAmount).toBe(want);
    }
  });

  // SA-1078 S21 (SA-1164 22:24Z): BOTH statement builders take their total from the one statementOutstandingAmount helper, a
  // status-free roundMoney sum of the classifier's clamped balanceDue; a raw `total - paid` reduce coming back fails here.
  it("customers: both statement builders take outstandingAmount from the clamped classifier sum", () => {
    const src = stripComments(
      fs.readFileSync(path.join(SRC_ROOT, "customers/customer-statement.ts"), "utf8"),
    );
    const helper = src.match(/function statementOutstandingAmount\([\s\S]*?\n\}/)?.[0] ?? "";
    expect(helper).toMatch(/\bclassifyInvoiceBalance\(/);
    expect(helper).toMatch(/\.balanceDue\b/);
    expect(helper).toMatch(/\broundMoney\(/);
    // never the gross: no amountPaid, no `total -`, no `- <something>paid` (the netting reduce S1-S3 removed)
    expect(helper).not.toMatch(/amountPaid/);
    expect(helper).not.toMatch(/\btotal\b\)?\s*-/); // also `Number(inv.total) - ...`
    expect(helper).not.toMatch(/-\s*\w*[Pp]aid\b/);
    expect(src.match(/\bstatementOutstandingAmount\(/g)?.length).toBe(3); // the definition and the two builders
    expect(src.match(/const outstanding = statementOutstandingAmount\(/g)?.length).toBe(2);
  });

  it("bookkeeping: the per-customer aging overdue figure", async () => {
    const prisma = createMockPrisma();
    prisma.tenantConfig.findUnique.mockResolvedValue(null);
    jest.spyOn(prisma, "getTenantId").mockReturnValue("t1");
    // SA-1551 R2: the per-customer overdue comes from the receivables reader's statement (same fixtures)
    prisma.$queryRaw.mockImplementation(receivablesFromFindMany(prisma) as any);
    const svc = Object.create(BookkeepingService.prototype) as BookkeepingService;
    (svc as any).prisma = prisma;
    const cust = { id: "c1", businessName: "Acme", contactName: null, phone: null };
    for (const [rows, want] of [
      [[overpaid], 0],
      [[overpaid, owes], 50],
    ] as const) {
      prisma.invoice.findMany.mockResolvedValue(rows.map((r) => ({ ...r, customer: cust })));
      const res: any = await svc.getCustomerBalanceSummary();
      expect(res.data[0].overdue).toBe(want);
    }
  });
});
