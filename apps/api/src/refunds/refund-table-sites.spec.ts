/**
 * SA-1552 PR1 (section 8, test 14; G4) - the refund table has ONE writer and ONE reader.
 *
 * Fails when:
 *   - any non-spec file other than the allowed ones touches the `customerRefund` delegate, or `"CustomerRefund"` in raw SQL;
 *   - a file outside the one-entry list imports `refunds/refund-reader` (net-sales, tax and stock readers never do);
 *   - a file outside `refunds/` imports the writer for anything but the two carry helpers (nothing calls the payout
 *     entries yet: PR3a adds the route);
 *   - the writer names a VOID status (row 39's seam has no writer), or a required parameter gets a default.
 * Comments are blanked, every detector has a self-test, and an empty scan fails.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { API_SRC_ROOT, codeOnly, collectSourceFiles } from "../testing/source-scan";

const rel = (f: string) => path.relative(API_SRC_ROOT, f).split(path.sep).join("/");
const files = () =>
  collectSourceFiles().map((f) => ({ file: rel(f), code: codeOnly(fs.readFileSync(f, "utf8")) }));

const DELEGATE = /\bcustomerRefund\b/;
const RAW_TABLE = /\b(?:FROM|INTO|UPDATE|JOIN)\s+"CustomerRefund"/i;
const READER_IMPORT = /from\s+["'][./]*(?:\.\.\/)?refunds\/refund-reader["']/;
const WRITER_IMPORT =
  /import\s*(?:type\s*)?\{([^}]*)\}\s*from\s+["'][./]*(?:\.\.\/)?refunds\/refund-writer["']/g;

/** The writer, the reader, and the one pre-existing read (a count in the customer-move guard). */
const TOUCH_ALLOWED = [
  "refunds/refund-writer.ts",
  "refunds/refund-reader.ts",
  "refunds/testing/payout-world.ts", // SA-1552 R1: seeds PAID payout rows for the money-out DB specs
  "testing/prisma-mock.ts", // the shared unit-test mock lists every model
  "invoices/invoice-customer-move.ts", // SA-1552 PR0: counts refund rows on an invoice before a move (a read)
  "invoices/nightly-checks.ts", // W-3300: sums the paid refund rows of a credit memo or an advance (a read)
];
/** The reader's importers: the frozen figure (W-2034), the kept-credit set (W-1899) and, from R1, the four money-out readers. */
const READER_IMPORTERS = [
  "bookkeeping/bookkeeping.service.ts", // SA-1552 R1: cash flow and refund history
  "bookkeeping/refund-history.ts", // type-only
  "credit-notes/credit-notes.service.ts", // SA-1552 PR5: the memo page's refund lines
  "customers/account-statement.ts", // SA-1552 PR5: the statement's refund lines
  "customers/advance-history.ts", // SA-1552 PR5: the advance history's refund lines
  "customers/available-credit.ts",
  "invoices/kept-credit-undo.ts",
  "invoices/lowered-after-payment.ts", // W-2590: cash paid back out of a cut's credit
  "orders/counter-sale/counter-sale-today.service.ts", // SA-1552 R1: the drawer figure
  "orders/counter-sale/day-close/day-close-facts.ts", // SA-1552 R1: the close fold
  "returns/cash-left.ts", // W-3361: what was paid out of an undone return's credit
  "returns/cash-refund-cap.ts", // W-3198: cash paid out for a sale uses up its cash
  "returns/inline-returns.service.ts", // W-3198: the same, by "Record return"
  "returns/returns.service.ts", // W-3198: the cash part of a return's refund
];
/** What a file outside `refunds/` may take from the writer: the three carry helpers (W-3361: an undone return's payouts move). */
const WRITER_CARRIES = [
  "repointCustomerRefundsInTx",
  "deleteTenantRefundsInTx",
  "movePaidPayoutsInTx",
];

describe("SA-1552 PR1: one writer, one reader of CustomerRefund", () => {
  it("the scan sees the sources, the writer and the reader (an empty scan must not read green)", () => {
    const all = files().map((f) => f.file);
    expect(all.length).toBeGreaterThan(500);
    expect(all).toEqual(
      expect.arrayContaining(["refunds/refund-writer.ts", "refunds/refund-reader.ts"]),
    );
  });

  it("detectors flag a delegate use, raw SQL and an import, and ignore a comment", () => {
    expect(DELEGATE.test(codeOnly("await tx.customerRefund.update({ data });"))).toBe(true);
    expect(DELEGATE.test(codeOnly("// tx.customerRefund.update"))).toBe(false);
    expect(
      RAW_TABLE.test(codeOnly('await tx.$executeRaw`DELETE FROM "CustomerRefund" WHERE x`')),
    ).toBe(true);
    expect(RAW_TABLE.test(codeOnly('tx.$queryRaw`SELECT 1 FROM "CustomerRefund"`'))).toBe(true);
    expect(READER_IMPORT.test('import { x } from "../refunds/refund-reader";')).toBe(true);
  });

  it("no file outside the allowed three touches the delegate or the table in raw SQL", () => {
    const touching = files()
      .filter((f) => DELEGATE.test(f.code) || RAW_TABLE.test(f.code))
      .map((f) => f.file)
      .filter((f) => !TOUCH_ALLOWED.includes(f));
    expect(touching).toEqual([]);
    const writer = files().find((f) => f.file === "refunds/refund-writer.ts")!;
    expect(DELEGATE.test(writer.code)).toBe(true);
  });

  it("only the listed files import the reader: net-sales, tax and stock readers never do", () => {
    const importers = files()
      .filter(
        (f) =>
          !f.file.startsWith("refunds/") &&
          READER_IMPORT.test(fs.readFileSync(path.join(API_SRC_ROOT, f.file), "utf8")),
      )
      .map((f) => f.file);
    expect(importers).toEqual(READER_IMPORTERS);
  });

  it("money-out readers reach CustomerRefund only through refund-reader", () => {
    const readers = READER_IMPORTERS.filter(
      (f) => !f.startsWith("customers/") && !f.startsWith("invoices/"),
    );
    expect(readers).toHaveLength(9); // + the credit memo read (PR5), the three of W-3198 and the undone return's cash (W-3361)
    for (const f of readers) {
      const src = fs.readFileSync(path.join(API_SRC_ROOT, f), "utf8");
      expect(READER_IMPORT.test(src)).toBe(true);
      expect(DELEGATE.test(codeOnly(src))).toBe(false);
    }
  });

  it("nothing outside refunds/ calls a payout entry yet: only the three carry helpers are imported from the writer", () => {
    const taken: string[] = [];
    for (const f of files().filter((x) => !x.file.startsWith("refunds/"))) {
      const text = fs.readFileSync(path.join(API_SRC_ROOT, f.file), "utf8");
      for (const m of text.matchAll(WRITER_IMPORT))
        for (const name of m[1]
          .split(",")
          .map((s) => s.trim().replace(/^type\s+/, ""))
          .filter(Boolean))
          taken.push(`${f.file}:${name}`);
    }
    const bad = taken.filter((t) => !WRITER_CARRIES.includes(t.split(":")[1]));
    expect(bad).toEqual([]);
    expect(taken.map((t) => t.split(":")[1]).sort()).toEqual([...WRITER_CARRIES].sort());
  });

  it("the writer never writes a VOID status and gives sourceKind and tenantId no default", () => {
    const writer = files().find((f) => f.file === "refunds/refund-writer.ts")!.code;
    expect(/status\s*:\s*["']VOID["']|SET\s+status\s*=\s*'VOID'/i.test(writer)).toBe(false);
    expect(/voidedAt|voidedById|voidReason/.test(writer)).toBe(false);
    const input = writer.slice(writer.indexOf("export interface RecordRefundInput"));
    const body = input.slice(0, input.indexOf("}"));
    expect(/\btenantId:\s/.test(body)).toBe(true);
    expect(/\bsourceKind:\s/.test(body)).toBe(true);
    expect(/(tenantId|sourceKind)\?/.test(body)).toBe(false);
    expect(/sourceKind\s*=\s*["']/.test(writer)).toBe(false);
  });
});
