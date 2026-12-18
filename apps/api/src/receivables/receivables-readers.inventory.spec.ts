/**
 * SA-1551 (row 38) R2: the receivables-reader pin, in ENFORCE mode. Every place that reads a set of invoices AND names a
 * balance or an open-status set is either `readReceivables` (`receivables-reader.ts`) or listed in `ALLOWED` with the
 * reason it is not a "what is owed on a set of invoices" figure, or the PR that moves it. A NEW site fails this spec:
 * call `readReceivables` instead of summing balances again.
 *
 * Source scan of every non-spec `apps/api/src/**\/*.ts`, comments stripped. `bookkeeping/bookkeeping.service.ts` is
 * scanned per class member (`file#method`), so a switched method drops off by itself while its neighbours stay listed.
 * `PINNED` is the size of `ALLOWED`: it may only fall (R3, R4 and R6 lower it). The SA-770 pin
 * (`invoices/overdue-readers-inventory.spec.ts`) stays beside this one.
 */
import * as fs from "fs";
import * as path from "path";
import { API_SRC_ROOT, codeOnly, collectSourceFiles } from "../testing/source-scan";

/** An invoice read: an ORM set read or raw SQL over "Invoice". */
const SET_READ = /\.invoice\.(findMany|aggregate|groupBy)\(|FROM\s+"Invoice"/;
/** A balance, a balance predicate, or an open-status set. */
const MONEY =
  /\b(confirmedBalance|classifyInvoiceBalance|signedBalance|sumConfirmed|balanceDueSql|confirmedPaidSql|OPEN_BALANCE_INVOICE_WHERE|RECEIVABLE_DRAFT_WHERE|OPEN_INVOICE_STATUSES|KPI_SUMMARY_EXCLUDED)\b|InvoiceStatus\.(SENT|PARTIAL|OVERDUE)/;

const PER_METHOD = new Set(["bookkeeping/bookkeeping.service.ts"]);
/** A class member at two spaces of indent: `  name(`, `  async name(`, `  private async name<T>(`. */
const MEMBER =
  /^ {2}(?:(?:private|protected|public|static|async|readonly)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>\n]*>)?\(/gm;

const R3 = "moves to readReceivables in SA-1551 R3 (statements and the customers list)";
const R4 = "moves to readReceivables in SA-1551 R4 (tiles and buyer screens)";

const ALLOWED: Record<string, string> = {
  "receivables/receivables-reader.ts":
    "THE reader (one statement, balanceDueSql / confirmedPaidSql)",
  "invoices/invoice-balance-sql.ts": "the SQL predicates the reader is built from",
  // bookkeeping: what stays off the reader in R2
  "bookkeeping/bookkeeping.service.ts#findAll":
    "the payments ledger list: one row per payment, no set balance",
  "bookkeeping/bookkeeping.service.ts#getCustomerBalanceSummary":
    "balance and overdue come from readReceivables; the read that stays is the SIGNED closingBalance (invoiced - received, Dr/Cr)",
  "bookkeeping/bookkeeping.service.ts#getInvoiceDetailsReport":
    "one row per invoice in a date window (paid ones too), each with its own balance; never a receivables total",
  "bookkeeping/bookkeeping.service.ts#getBadDebtsReport":
    "WRITTEN_OFF invoices: written-off money, not owed",
  "bookkeeping/bookkeeping.service.ts#getReceivableSummary":
    "SIGNED invoice-row balance by owner ruling 2026-10-11 (an overpayment shows negative); kept on purpose",
  // R3 and R4 movers
  "customers/open-balances.ts": R3,
  "customers/customer-statement.ts": R3,
  "customers/account-statement.ts": R3,
  "customers/invoice-account-balance.ts": R3,
  "invoices/invoice-kpi-summary.ts": R4,
  "buyer/buyer-dashboard.service.ts": R4,
  "buyer/buyer.controller.ts": R4,
  // per-invoice reads and writers: one invoice's own balance, never a figure over a set
  "invoices/invoices.service.ts":
    "invoice writers: one invoice's paid-to-date and status (send, edit, fees)",
  "invoices/invoice-list.ts":
    "the invoice list's per-row balanceDue (classifyInvoiceBalance), never summed",
  "invoices/invoice-send-guard.ts": "send / void guards on one locked invoice",
  "invoices/delivery-payment-writer.ts":
    "the driver's stop payment: its own orders' payable invoices, locked, each with its own balance (moved out of invoices.service.ts by W-1503 A4, not a new site)",
  "invoices/locked-invoice-edit.ts": "the locked read of one invoice before an edit",
  "invoices/order-edit-revert-set.ts":
    "which issued invoices an order edit reverts to DRAFT (a status set, no money)",
  "invoices/payment-void-tx.ts": "voiding one payment: that invoice's status recompute",
  "invoices/price-adjustment-ledger.ts": "one invoice's price adjustment against its paid-to-date",
  "credit-notes/credit-notes.service.ts":
    "applying a credit to one invoice: that invoice's paid-to-date",
  "credit-notes/auto-apply-candidates.ts": "which credits send() can sweep onto one invoice",
  "customers/customers.service.ts":
    "applying an advance to one invoice: that invoice's paid-to-date",
  "returns/inline-return-refund.ts": "one invoice's refundable paid amount",
  "routes/run-invoice-balance.ts":
    "the run's per-order payable invoice list, each with its own balance",
  "payment-requests/payment-requests.service.ts":
    "a payment request's oldest-first allocation list, per-invoice balances, never summed",
  "import/import.service.ts": "the importer maps a source status to InvoiceStatus and writes it",
  "buyer/statement.service.ts":
    "the buyer's monthly statement: the month's payments split by method",
  "customers/advance-pairs-report.ts":
    "W-2158: a dry-run report pairing an advance with an open invoice; each invoice's own confirmedBalance beside the pair, never summed, nothing written",
  "orders/order-invoice-overdue.ts":
    "W-1995: one order's invoices, each with its own classifyInvoiceBalance figure stamped on the staff order card, never summed",
  "invoices/nsf-fee-invoice.ts":
    "W-1903: sets SENT on the one fee invoice it creates; reads one invoice's total and payments by id for its ledger check, and fee invoice statuses by id for a page of payments; no set-wide balance read",
};

/** The size of `ALLOWED`. Lower it when a site moves to the reader; never raise it. */
const PINNED = 33; // W-1995: +1 is the order card's per-invoice overdue stamp (one order's invoices, each its own balance, never summed); W-2158: +1 is the advance-pairs dry-run report (one invoice's own balance per pair, never summed); W-1503 A4: +1 is the stop writer MOVED out of invoices.service.ts (already allowed there), not a new read; W-1903: +1 is the NSF fee invoice writer (a status set and a by-id status read, no balance)

/**
 * Hygiene C1b: files that hold bodies moved verbatim out of a listed file count as that file's ONE site (the same reads,
 * split across two files), so a move never raises PINNED.
 */
const MOVED_FROM: Record<string, string> = {
  "invoices/invoice-payments.ts": "invoices/invoices.service.ts",
};

function membersOf(code: string): Array<{ name: string; body: string }> {
  const starts = [...code.matchAll(MEMBER)];
  return starts.map((m, i) => ({
    name: m[1],
    body: code.slice(m.index, i + 1 < starts.length ? starts[i + 1].index : undefined),
  }));
}

function flaggedSites(): string[] {
  const sites: string[] = [];
  for (const file of collectSourceFiles()) {
    const rel = path.relative(API_SRC_ROOT, file).split(path.sep).join("/");
    if (rel.endsWith(".d.ts")) continue;
    const code = codeOnly(fs.readFileSync(file, "utf8"));
    if (PER_METHOD.has(rel)) {
      for (const m of membersOf(code))
        if (SET_READ.test(m.body) && MONEY.test(m.body)) sites.push(`${rel}#${m.name}`);
    } else if (SET_READ.test(code) && MONEY.test(code)) sites.push(MOVED_FROM[rel] ?? rel);
  }
  return [...new Set(sites)].sort();
}

describe("SA-1551 R2: every set-of-invoices balance read goes through readReceivables (enforce)", () => {
  const sites = flaggedSites();

  it("the scan finds sites (it works at all)", () => {
    expect(sites.length).toBeGreaterThan(0);
    expect(sites).toContain("receivables/receivables-reader.ts");
  });

  it("no flagged site is missing from ALLOWED: call readReceivables, or list it with a reason", () => {
    expect(sites.filter((s) => !(s in ALLOWED))).toEqual([]);
  });

  it("no ALLOWED entry is stale (each still matches the scan)", () => {
    expect(Object.keys(ALLOWED).filter((s) => !sites.includes(s))).toEqual([]);
  });

  it("every ALLOWED entry carries a reason, and the pinned count only falls", () => {
    for (const reason of Object.values(ALLOWED)) expect(reason.trim().length).toBeGreaterThan(10);
    expect(Object.keys(ALLOWED)).toHaveLength(PINNED);
  });

  it.each([
    "getSummary",
    "getMobileDashboard",
    "getFinanceDashboard",
    "getArAgingInvoices",
    "getArAgingDetails",
    "getCustomerBalanceSummary",
  ])("bookkeeping %s reads its owed money through readReceivables", (name) => {
    const code = codeOnly(
      fs.readFileSync(path.join(API_SRC_ROOT, "bookkeeping/bookkeeping.service.ts"), "utf8"),
    );
    const member = membersOf(code).find((m) => m.name === name);
    expect(member?.body).toMatch(/\breadReceivables\(/);
    expect(member?.body).not.toMatch(/\bconfirmedBalance\(/);
  });
});
