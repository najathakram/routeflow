/**
 * IF-3c PR 23a: an invoice posted as an opening balance (marker `legacyDocumentId`) is a receivable, never a sale.
 * The fake below applies the `where` it is given (status.notIn, legacyDocumentId, customerId) to a small invoice table, so a
 * reader that forgets the predicate sums the marked row and the assertion goes red on the NUMBER, not on a call shape.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { InvoiceStatus, MigrationSource } from "@prisma/client";
import { openingMarker } from "../legacy-import/post/opening-marker";
import {
  EXCLUDE_OPENING_INVOICES,
  EXCLUDE_OPENING_INVOICES_ONLY,
  fetchAccrualNetSales,
  fetchAccrualNetSalesByCustomer,
  fetchAccrualNetSalesByCustomerRows,
  fetchInvoicedSaleLines,
  isOpeningInvoice,
} from "./invoiced-sales";

const MARKER = openingMarker({ source: MigrationSource.CSV, sourceKey: "acme-open-1" });
const window = { gte: new Date("2026-01-01"), lte: new Date("2026-12-31") };

const TABLE = [
  {
    customerId: "c1",
    status: InvoiceStatus.SENT,
    total: 100,
    taxAmount: 10,
    legacyDocumentId: null,
  },
  {
    customerId: "c1",
    status: InvoiceStatus.SENT,
    total: 200,
    taxAmount: 0,
    legacyDocumentId: MARKER,
  },
];

function matches(row: any, where: any): boolean {
  if (where.legacyDocumentId === null && row.legacyDocumentId !== null) return false;
  if (where.status?.notIn && where.status.notIn.includes(row.status)) return false;
  if (where.customerId && where.customerId !== row.customerId) return false;
  return true;
}
const rowsFor = (where: any) =>
  TABLE.filter((r) => matches(r, where)).map((r) => ({
    ...r,
    issueDate: new Date("2026-06-01"),
    paidAt: null,
    items: [],
  }));
const sum = (rows: any[], k: "total" | "taxAmount") => rows.reduce((a, r) => a + r[k], 0);

const db: any = {
  invoice: {
    findMany: jest.fn(async ({ where }: any) => rowsFor(where)),
    aggregate: jest.fn(async ({ where }: any) => {
      const rows = rowsFor(where);
      return { _sum: { total: sum(rows, "total"), taxAmount: sum(rows, "taxAmount") } };
    }),
    groupBy: jest.fn(async ({ where }: any) => {
      const rows = rowsFor(where);
      return rows.length
        ? [
            {
              customerId: "c1",
              _sum: { total: sum(rows, "total"), taxAmount: sum(rows, "taxAmount") },
            },
          ]
        : [];
    }),
  },
  stockMovement: { findMany: jest.fn(async () => []) },
  product: { findMany: jest.fn(async () => []) },
  creditNote: {
    aggregate: jest.fn(async () => ({ _sum: {} })),
    groupBy: jest.fn(async () => []),
    findMany: jest.fn(async () => []),
  },
  return: {
    aggregate: jest.fn(async () => ({ _sum: {} })),
    groupBy: jest.fn(async () => []),
    findMany: jest.fn(async () => []),
  },
  invoiceWriteOffEvent: { aggregate: jest.fn(async () => ({ _sum: {} })) },
};

describe("IF-3c opening-balance invoices are not sales", () => {
  it("the predicate is the marker column and reads a real marker as opening", () => {
    expect(EXCLUDE_OPENING_INVOICES_ONLY).toEqual({ legacyDocumentId: null });
    expect(EXCLUDE_OPENING_INVOICES).toMatchObject(EXCLUDE_OPENING_INVOICES_ONLY);
    expect(isOpeningInvoice({ legacyDocumentId: MARKER })).toBe(true);
    expect(isOpeningInvoice({ legacyDocumentId: null })).toBe(false);
    expect(isOpeningInvoice({})).toBe(false);
  });

  it("a sales total and a tax total leave the marked invoice out", async () => {
    const r = await fetchAccrualNetSales(db, "t1", window as any);
    expect(r.gross).toBe(90);
    expect(r.net).toBe(90);
  });

  it("the by-customer total leaves it out", async () => {
    const m = await fetchAccrualNetSalesByCustomer(db, "t1", window as any);
    expect(m.get("c1")?.gross).toBe(90);
  });

  it("the by-customer rows (analytics buckets) leave it out", async () => {
    const m = await fetchAccrualNetSalesByCustomerRows(db, "t1", window as any);
    expect(m.get("c1")?.gross).toBe(90);
  });

  it("the sold-lines read asks for unmarked invoices only", async () => {
    await fetchInvoicedSaleLines(db, { from: window.gte, to: window.lte, dateBasis: "issueDate" });
    const where = db.invoice.findMany.mock.calls.at(-1)[0].where;
    expect(where.legacyDocumentId).toBeNull();
  });

  it("the tobacco reports share the common status set and the predicate (no private copy)", () => {
    for (const f of ["tobacco.service.ts", "tobacco-report.service.ts"]) {
      const src = readFileSync(join(__dirname, "..", "tobacco", f), "utf8");
      expect(src).not.toMatch(/const REAL_INVOICE_STATUSES/);
      expect(src).toMatch(/EXCLUDE_OPENING_INVOICES/);
    }
  });
});
