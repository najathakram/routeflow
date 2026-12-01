/**
 * SA-1551 (row 38) R1: the receivables reader's guards, its one mapper and its tenant-day buckets, on a fake raw-SQL db
 * (the real-database proofs are receivables-reader.db.spec.ts and receivables-parity.db.spec.ts). Dummy data only.
 */
import { Logger } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { classifyInvoiceBalance } from "../invoices/invoice-balance-classify";
import { overdueCutoff } from "../common/calendar-date";
import {
  RECEIVABLES_ROWS_WARN,
  readReceivables,
  receivablesSql,
  toReceivableRow,
} from "./receivables-reader";

type Sql = Prisma.Sql;

const sqlRow = (over: Record<string, unknown> = {}) => ({
  id: "inv-1",
  invoiceNumber: "INV-1",
  customerId: "acme-1",
  status: "SENT",
  orderStatus: null,
  total: "100.00",
  confirmedPaid: "0",
  dueDate: new Date("2026-11-01T00:00:00.000Z"),
  issueDate: new Date("2026-10-01T00:00:00.000Z"),
  sentAt: new Date("2026-10-01T12:00:00.000Z"),
  depositPercent: null,
  depositDueDate: null,
  expectedPaymentMethod: null,
  ...over,
});

function fakeDb(rows: unknown[] = []) {
  const calls: Sql[] = [];
  return {
    calls,
    db: {
      $queryRaw: jest.fn(async (sql: Sql) => {
        calls.push(sql);
        return rows;
      }),
      $executeRaw: jest.fn(async () => {
        throw new Error("the reader never writes");
      }),
    },
  };
}

const NOW = new Date("2026-12-01T05:30:00.000Z");
// `tenantContext: null` is the cron / system shape; a request path passes its TenantContextService.
const scope = { tenantId: "t-acme", now: NOW, zone: "America/Chicago", tenantContext: null };

describe("readReceivables: guards (T8)", () => {
  it("an empty tenant id throws before any read", async () => {
    const { db, calls } = fakeDb();
    await expect(readReceivables(db, { ...scope, tenantId: "" })).rejects.toThrow(/tenant id/);
    expect(calls).toHaveLength(0);
  });

  it("a request tenant that differs from the tenant id throws before any read; the same one reads", async () => {
    const { db, calls } = fakeDb();
    await expect(
      readReceivables(db, { ...scope, tenantContext: { getOrNull: () => "t-other" } }),
    ).rejects.toThrow(/differs/);
    expect(calls).toHaveLength(0);
    await readReceivables(db, { ...scope, tenantContext: { getOrNull: () => "t-acme" } });
    await readReceivables(db, { ...scope, tenantContext: { getOrNull: () => null } }); // a cron: no request tenant
    expect(calls).toHaveLength(2);
  });

  it("tenantContext is required: a scope without it does not compile, and throws before any read", async () => {
    const { db, calls } = fakeDb();
    const withoutContext = { tenantId: "t-acme", now: NOW, zone: "America/Chicago" };
    // @ts-expect-error tenantContext is required (pass null only on a cron or system path)
    await expect(readReceivables(db, withoutContext)).rejects.toThrow(/tenantContext/);
    expect(calls).toHaveLength(0);
  });

  it("now and zone are required: no default clock, no default zone", async () => {
    const { db } = fakeDb();
    await expect(readReceivables(db, { ...scope, now: new Date("nope") })).rejects.toThrow(/now/);
    await expect(readReceivables(db, { ...scope, zone: undefined as never })).rejects.toThrow(
      /zone/,
    );
  });

  it("a bad interval throws before any read; an empty customer list reads nothing", async () => {
    const { db, calls } = fakeDb();
    await expect(readReceivables(db, { ...scope, intervalDays: 0 })).rejects.toThrow(/interval/);
    const r = await readReceivables(db, { ...scope, customerIds: [] });
    expect(r.rows).toEqual([]);
    expect(r.summary.owed).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("is ONE statement per call, tenant-bound, with the customer ids as one array", async () => {
    const { db, calls } = fakeDb([sqlRow()]);
    await readReceivables(db, { ...scope, customerIds: ["acme-1", "acme-2"] });
    expect(calls).toHaveLength(1);
    expect(calls[0].values).toContain("t-acme");
    expect(calls[0].values).toContainEqual(["acme-1", "acme-2"]);
    expect(calls[0].sql).not.toMatch(/NOW\(\)/i);
    expect(receivablesSql("t-acme").sql).not.toMatch(/ANY\(/);
  });

  it("orders in SQL: by customer and due date, or newest issue date first with the invoice number as tiebreak", async () => {
    const { db, calls } = fakeDb([sqlRow()]);
    await readReceivables(db, { ...scope, order: "issuedNewestFirst" });
    const by = (sql: string) => sql.slice(sql.lastIndexOf("ORDER BY")).replace(/\s+/g, " ").trim();
    expect(by(calls[0].sql)).toBe(
      'ORDER BY "i"."issueDate" DESC, "i"."invoiceNumber" ASC, "i"."id"',
    );
    expect(by(receivablesSql("t-acme").sql)).toBe(
      'ORDER BY "i"."customerId", "i"."dueDate" ASC NULLS FIRST, "i"."id"',
    );
  });
});

describe("the one mapper", () => {
  it("kind follows the status only", () => {
    const k = (status: string, orderStatus: string | null) =>
      toReceivableRow(sqlRow({ status, orderStatus }), "2026-11-30", 30).kind;
    expect(["SENT", "VIEWED", "PARTIAL", "OVERDUE"].map((s) => k(s, null))).toEqual([
      "OWED",
      "OWED",
      "OWED",
      "OWED",
    ]);
    expect(k("DRAFT", "DELIVERED")).toBe("DELIVERED_NOT_INVOICED");
    expect(k("DRAFT", "REFUSED")).toBe("DELIVERED_NOT_INVOICED");
    expect(k("DRAFT", "PENDING")).toBe("OTHER_DRAFT");
    expect(k("DRAFT", null)).toBe("OTHER_DRAFT");
    expect(() => k("PAID", null)).toThrow(/not read/);
  });

  it("only an OWED row has a bucket; a part-paid invoice ages its remaining balance", () => {
    const owed = toReceivableRow(
      sqlRow({
        total: "100.00",
        confirmedPaid: "60.00",
        dueDate: new Date("2026-10-21T00:00:00Z"),
      }),
      "2026-11-30",
      30,
    );
    expect(owed).toEqual(
      expect.objectContaining({ balance: 40, confirmedPaid: 60, daysPastDue: 40, bucket: "b2" }),
    );
    const draft = toReceivableRow(
      sqlRow({
        status: "DRAFT",
        orderStatus: "DELIVERED",
        dueDate: new Date("2026-08-01T00:00:00Z"),
      }),
      "2026-11-30",
      30,
    );
    expect(draft.bucket).toBeNull();
  });

  it("T5: no due date reads Current, and the row keeps dueDate null", () => {
    const r = toReceivableRow(
      sqlRow({ status: "OVERDUE", dueDate: null, issueDate: new Date("2026-08-02T00:00:00Z") }),
      "2026-11-30",
      30,
    );
    expect(r).toEqual(
      expect.objectContaining({ dueDate: null, daysPastDue: 0, bucket: "current" }),
    );
  });

  it("the balance is clamped at 0 (T10) and a non-number figure throws rather than ship a hole", () => {
    expect(toReceivableRow(sqlRow({ confirmedPaid: "110.00" }), "2026-11-30", 30).balance).toBe(0);
    expect(() => toReceivableRow(sqlRow({ total: null }), "2026-11-30", 30)).toThrow(/total/);
    expect(() => toReceivableRow(sqlRow({ invoiceNumber: undefined }), "2026-11-30", 30)).toThrow(
      /invoiceNumber of inv-1 is undefined/,
    );
  });

  it("T15: the deposit decorations ride the row, never a second balance", () => {
    const r = toReceivableRow(
      sqlRow({
        depositPercent: "25.00",
        depositDueDate: new Date("2026-11-29T00:00:00Z"),
        expectedPaymentMethod: "CHECK",
      }),
      "2026-11-30",
      30,
    );
    expect(r).toEqual(
      expect.objectContaining({
        balance: 100,
        depositAmount: 25,
        depositDueDate: new Date("2026-11-29T00:00:00Z"),
        expectedPaymentMethod: "CHECK",
      }),
    );
  });
});

describe("T9: buckets on the tenant's day", () => {
  // America/Chicago at 2026-12-01T05:30Z is still 2026-11-30 (23:30 local): a UTC day would shift every edge.
  const dues = ["2026-11-30", "2026-11-29", "2026-10-31", "2026-10-30", "2026-08-31"];
  it("Current / 1-30 / 1-30 / 31-60 / 90+", async () => {
    const { db } = fakeDb(
      dues.map((d, n) => sqlRow({ id: `inv-${n}`, dueDate: new Date(`${d}T00:00:00.000Z`) })),
    );
    const { rows } = await readReceivables(db, scope);
    expect(rows.map((r) => r.bucket)).toEqual(["current", "b1", "b1", "b2", "b4"]);
  });

  it("a row is outside Current exactly when classifyInvoiceBalance says overdue, across zones and a DST change", async () => {
    const zones = ["America/Chicago", "Pacific/Auckland", "UTC", "Asia/Kolkata", null];
    // 2026-11-01 is the US daylight-saving change; 2026-04-05 is New Zealand's.
    const nows = [
      "2026-11-01T06:30:00Z",
      "2026-11-02T04:59:00Z",
      "2026-04-05T13:00:00Z",
      "2026-12-01T05:30:00Z",
    ];
    const dueDays = [
      "2026-10-30",
      "2026-10-31",
      "2026-11-01",
      "2026-04-04",
      "2026-04-05",
      "2026-11-30",
    ];
    for (const zone of zones)
      for (const iso of nows) {
        const now = new Date(iso);
        const { db } = fakeDb(
          dueDays.map((d, n) => sqlRow({ id: `inv-${n}`, dueDate: new Date(`${d}T00:00:00Z`) })),
        );
        const { rows } = await readReceivables(db, {
          tenantId: "t-acme",
          now,
          zone,
          tenantContext: null,
        });
        for (const r of rows) {
          const { isOverdue } = classifyInvoiceBalance(
            { status: r.status, total: r.total, dueDate: r.dueDate, payments: [] },
            overdueCutoff(now, zone),
          );
          expect({ zone, iso, due: r.dueDate, outside: r.bucket !== "current" }).toEqual({
            zone,
            iso,
            due: r.dueDate,
            outside: isOverdue,
          });
        }
      }
  });

  it("another interval moves the edges, never a total", async () => {
    const rowsIn = dues.map((d, n) =>
      sqlRow({ id: `inv-${n}`, dueDate: new Date(`${d}T00:00:00.000Z`) }),
    );
    const a = await readReceivables(fakeDb(rowsIn).db, scope);
    const b = await readReceivables(fakeDb(rowsIn).db, { ...scope, intervalDays: 15 });
    expect(b.rows.map((r) => r.bucket)).toEqual(["current", "b1", "b2", "b3", "b4"]);
    expect(b.summary.owed).toBe(a.summary.owed);
    expect(b.summary.overdue).toBe(a.summary.overdue);
  });
});

describe("T16: totals never truncate", () => {
  it(`returns every row's money at ${RECEIVABLES_ROWS_WARN + 1} owing rows and logs once`, async () => {
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const many = Array.from({ length: RECEIVABLES_ROWS_WARN + 1 }, (_, n) =>
      sqlRow({ id: `inv-${n}`, customerId: `acme-${n % 7}`, total: "1.01" }),
    );
    const { db, calls } = fakeDb(many);
    const { rows, summary } = await readReceivables(db, scope);
    expect(calls).toHaveLength(1);
    expect(rows).toHaveLength(RECEIVABLES_ROWS_WARN + 1);
    expect(summary.owed).toBe(50_501.01); // 50,001 x 1.01, in cents
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
