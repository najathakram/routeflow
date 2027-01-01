/**
 * IF-3c PR 23b: credit notes against an opening-balance invoice come off neither net sales nor buyer spend, because the
 * invoice itself was never counted as a sale. The fake applies the `where` it is given, relation filter included, so a
 * reader that forgets the predicate nets a credit from sales that were never added and the NUMBER is wrong.
 */
import { InvoiceStatus } from "@prisma/client";
import { buyerSpendTotal } from "../buyer/buyer-spend";
import { computeInvoiceKpiSummary } from "../invoices/invoice-kpi-summary";
import {
  EXCLUDE_OPENING_INVOICES_SQL,
  fetchAccrualNetSales,
  fetchAccrualNetSalesByCustomer,
  fetchAccrualNetSalesByCustomerRows,
} from "./invoiced-sales";

type Row = Record<string, any>;
const window = { gte: new Date("2026-01-01"), lte: new Date("2026-12-31") };
const MARKER = "CSV:acme-open-1";

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === "OR") return cond.some((c: Row) => matches(row, c));
    if (key === "NOT") return !matches(row, cond);
    if (key === "invoice") return row.invoice ? matches(row.invoice, cond) : false;
    const v = row[key] === undefined && cond === null ? null : row[key];
    if (cond === null || typeof cond !== "object" || cond instanceof Date) return v === cond;
    return Object.entries(cond).every(([op, arg]: [string, any]) => {
      if (op === "notIn") return !arg.includes(v);
      if (op === "not") return (v ?? null) !== arg;
      if (op === "startsWith") return v != null && String(v).startsWith(arg);
      if (op === "gte") return v >= arg;
      if (op === "lte") return v <= arg;
      throw new Error(`fake: unsupported ${key}.${op}`);
    });
  });
}
const model = (rows: Row[], field: string) => {
  const pick = (a: Row = {}) => rows.filter((r) => matches(r, a.where));
  const sum = (hit: Row[]) => hit.reduce((s, r) => s + Number(r[field] ?? 0), 0);
  return {
    findMany: jest.fn(async (a: Row) => pick(a)),
    aggregate: jest.fn(async (a: Row) => ({
      _sum: { [field]: sum(pick(a)), taxAmount: 0, total: sum(pick(a)) },
    })),
    groupBy: jest.fn(async (a: Row) => {
      const hit = pick(a);
      return hit.length
        ? [{ customerId: "c1", _sum: { [field]: sum(hit), taxAmount: 0, total: sum(hit) } }]
        : [];
    }),
  };
};

const openInv = { legacyDocumentId: MARKER };
const realInv = { legacyDocumentId: null };
const paidBackInv = { legacyDocumentId: null, feeForPaymentId: "paid-back:pay-1" }; // W-3415: owed, never a sale
const db: any = {
  invoice: model(
    [
      {
        customerId: "c1",
        status: InvoiceStatus.SENT,
        total: 100,
        legacyDocumentId: null,
        issueDate: window.gte,
      },
    ],
    "total",
  ),
  creditNote: model(
    [
      {
        tenantId: "t1",
        customerId: "c1",
        status: "ISSUED",
        amount: 10,
        invoiceId: "i-real",
        invoice: realInv,
        createdAt: window.gte,
      },
      {
        tenantId: "t1",
        customerId: "c1",
        status: "ISSUED",
        amount: 500,
        invoiceId: "i-open",
        invoice: openInv,
        createdAt: window.gte,
      },
      {
        tenantId: "t1",
        customerId: "c1",
        status: "ISSUED",
        amount: 70,
        invoiceId: "i-paid-back",
        invoice: paidBackInv,
        createdAt: window.gte,
      },
      {
        tenantId: "t1",
        customerId: "c1",
        status: "ISSUED",
        amount: 5,
        invoiceId: null,
        invoice: null,
        createdAt: window.gte,
      },
    ],
    "amount",
  ),
  return: model([], "refundAmount"),
  stockMovement: { findMany: jest.fn(async () => []) },
  product: { findMany: jest.fn(async () => []) },
  invoiceWriteOffEvent: { aggregate: jest.fn(async () => ({ _sum: {} })) },
};

describe("IF-3c credit notes against an opening-balance invoice are not netted from sales", () => {
  it("net sales nets the ordinary credit and the freeform one, never the marked invoice's", async () => {
    const r = await fetchAccrualNetSales(db, "t1", window as any);
    expect(r.creditNotes).toBe(15);
  });

  it("the by-customer net does the same", async () => {
    const m = await fetchAccrualNetSalesByCustomer(db, "t1", window as any);
    expect(m.get("c1")?.creditNotes).toBe(15);
  });

  it("the by-customer rows (analytics buckets) do the same", async () => {
    const m = await fetchAccrualNetSalesByCustomerRows(db, "t1", window as any);
    expect(m.get("c1")?.creditNotes).toBe(15);
  });

  it("buyer spend nets the same two credits only", async () => {
    const d: any = {
      ...db,
      order: {
        findMany: jest.fn(async () => []),
        aggregate: jest.fn(async () => ({ _sum: { total: 0 }, _count: 0 })),
      },
    };
    expect(await buyerSpendTotal(d, "c1", "America/Chicago")).toBe(85);
  });
});

describe("IF-3c average days to pay leaves opening invoices out (one SQL fragment)", () => {
  it("the KPI raw query carries the shared fragment, never a hand-typed one", async () => {
    const calls: any[][] = [];
    const prisma: any = {
      getTenantId: () => "t1",
      forTenant: () => ({
        invoice: { findMany: jest.fn(async () => []) },
        invoicePayment: { count: jest.fn(async () => 0) },
      }),
      $queryRaw: jest.fn(async (...args: any[]) => {
        calls.push(args);
        return [{ avgDays: 3 }];
      }),
    };
    await computeInvoiceKpiSummary(
      { prisma, resolveTenantInvoiceDefaults: async () => ({ timezone: null }) } as any,
      "2026-06-01",
      { role: "TENANT_ADMIN", sub: "u1" } as any,
    );
    expect(calls[0].slice(1)).toContain(EXCLUDE_OPENING_INVOICES_SQL);
    expect(EXCLUDE_OPENING_INVOICES_SQL.sql).toMatch(/legacyDocumentId" IS NULL/);
    expect(EXCLUDE_OPENING_INVOICES_SQL.sql).toMatch(
      /AND \("feeForPaymentId" IS NULL OR "feeForPaymentId" NOT LIKE \?\)$/,
    );
    expect(EXCLUDE_OPENING_INVOICES_SQL.values).toEqual(["paid-back:%"]);
    expect(calls[0][0].join("")).not.toContain("legacyDocumentId");
  });
});
