/**
 * SA-1208 D7 sites pin: "what credit is available" is computed in available-credit.ts and nowhere else.
 *
 * Part 1: the three statement files carry no credit arithmetic of their own (no `amountUsed` read, no advance
 * `balance` sum) and import the helper. Part 2: a census of every non-spec file under `apps/api/src` that reads a
 * credit note's `.amountUsed`. A NEW file that does is a new place that may answer the same question: add it to
 * CENSUS with the question it answers, or route it through available-credit.ts.
 */
import * as fs from "fs";
import * as path from "path";

const SRC = path.resolve(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");
const stripComments = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");

const STATEMENT_FILES = [
  "customers/customer-statement.ts",
  "customers/account-statement.ts",
  "buyer/statement.service.ts",
];

/** A credit note's `amountUsed` or an advance's `balance`, read by dot OR bracket (`n["amountUsed"]`). */
const AMOUNT_USED = /(\.|\[\s*["'`])amountUsed/g;
const BALANCE = /(\.|\[\s*["'`])balance\b/g;
/** Any read of the credit tables: a statement file may not run its own credit query. */
const CREDIT_READS =
  /\b(creditNote|advancePayment)\s*\.\s*(findMany|findFirst|aggregate|groupBy|count)/g;
const count = (code: string, re: RegExp) => (code.match(re) ?? []).length;

/**
 * What each statement file may still read directly, each a LEDGER DISPLAY or a different question, never the wallet:
 * customer-statement: the ledger's capped note and advance reads, the operator note read, one `n.amountUsed` (the
 * operator-only sweep amount) and two ledger-row `balance` displays; account-statement: the notes and advances reads
 * behind its credit LIST (its total goes through the helper).
 */
const ALLOWED: Record<string, { amountUsed: number; balance: number; reads: number }> = {
  "customers/customer-statement.ts": { amountUsed: 1, balance: 2, reads: 3 },
  "customers/account-statement.ts": { amountUsed: 0, balance: 0, reads: 2 },
  "buyer/statement.service.ts": { amountUsed: 0, balance: 0, reads: 0 },
};

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(e.name) && !/\.(spec|test)\.tsx?$/.test(e.name)) out.push(full);
  }
  return out;
}

/** Files that read `.amountUsed`, each with the different question it answers. Not "available credit". */
const CENSUS: Record<string, string> = {
  "bookkeeping/bookkeeping.service.ts": "ledger export of one credit note's remainder",
  "credit-notes/auto-apply-candidates.ts":
    "which notes the send-time sweep may spend (sweepable, not display)",
  "credit-notes/credit-audit.ts": "W-1504 audit row figures (remaining), never an offer of credit",
  "credit-notes/credit-note-summary.ts": "the credit-notes screen's open-credit tile",
  "credit-notes/credit-notes.service.ts":
    "writers and guards of a note's own spend, void and restore",
  "credit-notes/sourced-credit-guard.ts": "the inline-return delete guard on one sourced note",
  "customers/customer-statement.ts":
    "operator-only autoApplyCredit (the sweep amount), not the wallet",
  "customers/customers.service.ts": "does the customer own any open note (delete guard)",
  "invoices/invoice-void-tx.ts": "credit-note payment edit headroom",
  "returns/cash-left.ts":
    "W-3361: is a returned credit's use fully explained by its pay-outs and payments",
  "returns/inline-returns.service.ts":
    "W-3184: where one saved return's own credit went, not what the customer has",
};

describe("SA-1208 D7 sites pin: available credit has one home", () => {
  it.each(STATEMENT_FILES)("%s computes no credit of its own", (rel) => {
    const code = stripComments(read(rel));
    // SA-1214 / read A: dot AND bracket access, an advance `balance` read, and any new credit-table read.
    expect({
      amountUsed: count(code, AMOUNT_USED),
      balance: count(code, BALANCE),
      reads: count(code, CREDIT_READS),
    }).toEqual(ALLOWED[rel]);
    expect(code).not.toMatch(/\.reduce\([^;]*\.balance\b/); // no advance balance sum (a ledger row's display is fine)
    expect(code).toMatch(/available-credit/); // and it imports the helper
  });

  it("no new file reads a credit note's amountUsed without being classified", () => {
    const found = walk(SRC)
      .filter((f) => count(stripComments(fs.readFileSync(f, "utf8")), AMOUNT_USED) > 0)
      .map((f) => path.relative(SRC, f).split(path.sep).join("/"))
      .filter((f) => f !== "customers/available-credit.ts")
      .sort();
    expect(found).toEqual(Object.keys(CENSUS).sort());
  });
});

/** Non-spec files that sum or aggregate `advancePayment` balances, each with the different question it answers. */
const ADVANCE_BALANCE_CENSUS: Record<string, string> = {
  "customers/customers.service.ts":
    "the delete/merge liability test: any advance balance, any status, by design (SA-1214 A1 A-F4)",
  "invoices/payment-list-query.ts": "the staff payments screen's own advance summary",
  "invoices/credit-exposure.ts":
    "W-2174: nets the customer's spendable advances against the credit limit, via filterAvailableAdvances",
  "invoices/kept-credit-undo.ts":
    "W-1899: sums the credit kept from one receipt to undo it, never a customer's spendable balance",
};

describe("SA-1214 A1 sites pin: advance balances are summed in available-credit.ts only", () => {
  it("no file outside the census sums advance balances", () => {
    const readers = walk(SRC)
      .filter((f) => {
        const code = stripComments(fs.readFileSync(f, "utf8"));
        const touches = /advancePayment\s*\.\s*(findMany|aggregate|groupBy)/.test(code);
        // a `_sum` of balance, a reduce over `.balance`, or a for-loop that adds `.balance`
        const sums =
          /_sum\s*:\s*\{[^}]*balance|\.reduce\(\s*\([^)]*\)\s*=>[^;,]*\.balance|\bfor\s*\([^)]*\)\s*\{[^}]*(\+=|=\s*\w+\s*\+)[^;]*\.balance/.test(
            code,
          );
        return touches && sums;
      })
      .map((f) => path.relative(SRC, f).split(path.sep).join("/"))
      .filter((f) => f !== "customers/available-credit.ts")
      .sort();
    expect(readers).toEqual(Object.keys(ADVANCE_BALANCE_CENSUS).sort());
  });
});

/**
 * B1385 inventory pin: every non-spec file that reads advance rows is classified. A file that OFFERS or SUMS advances as
 * credit must route through `filterAvailableAdvances` / the statement helper (a DRAFT group's leftover is not credit);
 * the rest answer a different question. A NEW reader fails here until it is classified.
 */
const ADVANCE_READERS: Record<string, string> = {
  "audit/audit-history-query.ts":
    "W-2591: ids only, so an invoice's history shows the credit its payments made; reads no balance",
  "customers/account-statement.ts": "OFFERS: the portal credit list, via isAdvanceAvailable",
  "customers/advance-pairs-report.ts":
    "W-2158 dry run: filters through filterAvailableAdvances, lists a pairing for the owner, offers nothing",
  "customers/advance-history.ts": "the unfiltered staff history, flagged by isAdvanceAvailable",
  "customers/available-credit.ts": "the one reader (and filterAvailableAdvances)",
  "customers/customer-delete-preflight.ts": "liability check, any status by design",
  "customers/customer-statement.ts": "OFFERS: the ledger rows and tiles, via the helper",
  "customers/customers.service.ts":
    "OFFERS: getAdvancePayments and the apply, via filterAvailableAdvances",
  "invoices/correction/restore-sale.ts":
    "W-3626: names the credit a void made from this invoice, so the person is told; offers and spends none",
  "invoices/credit-exposure.ts":
    "W-2174: the credit limit nets spendable advances, via filterAvailableAdvances",
  "invoices/kept-credit-undo.ts":
    "W-1473 C3 + W-1899: finds the credit kept from a bounced or voided receipt, to freeze it",
  "invoices/invoices.service.ts": "writers, restores and voids of advances",
  "invoices/last-payment-method.ts":
    "W-2957: how the customer last paid (an advance paid by check says so too); reads no balance, offers no credit",
  "invoices/money-received.ts":
    "W-2567: money received; linked credit at its first amount while it stands (loadAdvanceSpendability), offers nothing",
  "invoices/own-credit.ts":
    "W-2591: a raised invoice uses the credit its own cut made, via filterAvailableAdvances",
  "invoices/payment-list-query.ts": "OFFERS: the Payments tile, via filterAvailableAdvances",
  "invoices/payment-receipt-group.ts": "receipt kept-credit line, via loadAdvanceSpendability",
  "invoices/payment-ref-dedupe.ts": "duplicate-reference check, not a balance",
  "invoices/unvoided-money.ts":
    "W-3626 1b: what of the credit a voided sale had used can pay it again, via filterAvailableAdvances",
  "orders/order-delete-invoices.ts":
    "W-2588: does a payment here back open credit (order delete guard); reads no balance",
  "payment-requests/connect-charge-review.service.ts": "charge review, not an offer of credit",
  "payment-review/payment-match.ts":
    "W-1491 P3 OFFERS: the bulk match preview, via filterAvailableAdvances; the apply goes through the customer door",
  "payment-review/payment-review-reader.ts":
    "OFFERS: UNAPPLIED list, via filterAvailableAdvances; the duplicate shortlist reads no balance",
  "payment-review/payment-review-writer.ts":
    "W-1491 P2: resolves the named advances inside the tenant before a mark; reads no balance, offers no credit",
  "routes/routes.service.ts": "run-cash settle writer",
};
/**
 * Each file that decides availability and how many predicate CALLS it must keep (one per site: customers.service has
 * the list and the apply; the B1397 history FLAGS each row with the same predicate, never a second rule).
 */
const MUST_FILTER: Array<[string, number]> = [
  ["customers/advance-history.ts", 1],
  ["customers/customers.service.ts", 2],
  ["invoices/own-credit.ts", 1],
  ["invoices/unvoided-money.ts", 1],
  ["invoices/payment-list-query.ts", 1],
  ["payment-review/payment-match.ts", 1],
  ["payment-review/payment-review-reader.ts", 1],
  ["customers/account-statement.ts", 1],
  ["customers/customer-statement.ts", 1],
  ["invoices/payment-receipt-group.ts", 1],
];

/**
 * B1613 pin: spendability has ONE read. `isAdvanceAvailable` is the rule and `loadAdvanceSourceStatuses` its input; no
 * file but available-credit.ts calls either (they go through `loadAdvanceSpendability`), so a seventh hand-paired site
 * cannot grow back. The debit's source check is the same read.
 */
const PAIRED = /\b(isAdvanceAvailable|loadAdvanceSourceStatuses)\s*\(/;

describe("B1613 pin: one spendability read", () => {
  it("no file outside available-credit.ts pairs the status load with the predicate by hand", () => {
    const pairing = walk(SRC)
      .filter((f) => PAIRED.test(stripComments(fs.readFileSync(f, "utf8"))))
      .map((f) => path.relative(SRC, f).split(path.sep).join("/"))
      .sort();
    expect(pairing).toEqual(["customers/available-credit.ts"]);
  });

  it("probe: the detector sees a call, ignores a comment and an import", () => {
    expect(PAIRED.test(stripComments("const s = await loadAdvanceSourceStatuses(db, a);"))).toBe(
      true,
    );
    expect(PAIRED.test(stripComments("x.filter((a) => isAdvanceAvailable (a, s))"))).toBe(true);
    expect(PAIRED.test(stripComments("// isAdvanceAvailable(a, s)"))).toBe(false);
    expect(PAIRED.test(stripComments('import { isAdvanceAvailable } from "./x";'))).toBe(false);
  });

  it("the debit reads spendability through the one read", () => {
    const code = stripComments(read("customers/advance-balance-write.ts"));
    expect(code).toMatch(/loadAdvanceSpendability\(/);
  });
});

describe("B1385 pin: advance readers are classified and the offering ones are filtered", () => {
  it("no unclassified file reads advance rows", () => {
    const readers = walk(SRC)
      .filter((f) =>
        /advancePayment\s*\.\s*(findMany|aggregate|groupBy)/.test(
          stripComments(fs.readFileSync(f, "utf8")),
        ),
      )
      .map((f) => path.relative(SRC, f).split(path.sep).join("/"))
      .sort();
    expect(readers).toEqual(Object.keys(ADVANCE_READERS).sort());
  });

  it.each(MUST_FILTER)(
    "%s calls the availability predicate (an import is not enough)",
    (rel, calls) => {
      // a CALL (`name(`), outside comments and import lines
      const code = stripComments(read(rel))
        .split(String.fromCharCode(10))
        .filter((l) => !l.startsWith("import "))
        .join(String.fromCharCode(10));
      expect(
        (code.match(/(filterAvailableAdvances|loadAdvanceSpendability)[(]/g) ?? []).length,
      ).toBeGreaterThanOrEqual(calls);
    },
  );
});
