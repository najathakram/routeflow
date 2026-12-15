/**
 * SA-1551 (row 38) R1: the receivables reader's guards, its one mapper and its tenant-day buckets, on a fake raw-SQL db
 * (the real-database proofs are receivables-reader.db.spec.ts and receivables-parity.db.spec.ts). Dummy data only.
 */
import { Logger } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { classifyInvoiceBalance } from "../invoices/invoice-balance-classify";
import { overdueCutoff, startOfLocalDay } from "../common/calendar-date";
import { confirmedPaidAtSql } from "../invoices/invoice-balance-sql";
import {
  RECEIVABLES_ROWS_WARN,
  readReceivables,
  receivablesAtCut,
  receivablesAtSql,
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
  orderId: null,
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
      toReceivableRow(
        sqlRow({ status, orderStatus, orderId: orderStatus && "o-1" }),
        "2026-11-30",
        30,
      ).kind;
    expect(["SENT", "VIEWED", "PARTIAL", "OVERDUE"].map((s) => k(s, null))).toEqual([
      "OWED",
      "OWED",
      "OWED",
      "OWED",
    ]);
    expect(k("DRAFT", "DELIVERED")).toBe("DELIVERED_NOT_INVOICED");
    expect(k("DRAFT", "REFUSED")).toBe("DELIVERED_NOT_INVOICED");
    expect(k("DRAFT", "PENDING")).toBe("OTHER_DRAFT");
    expect(k("DRAFT", null)).toBe("DELIVERED_NOT_INVOICED"); // no order, sentAt set: issued, then reopened (W-1552)
    expect(() => k("PAID", null)).toThrow(/not read/);
  });

  it("W-1552: a no-order DRAFT is delivered-not-invoiced only when sentAt is set; an order-linked one never by sentAt", () => {
    const k = (over: Record<string, unknown>, body: "today" | "at" = "today") =>
      toReceivableRow(sqlRow({ status: "DRAFT", ...over }), "2026-11-30", 30, body).kind;
    expect(k({ orderId: null })).toBe("DELIVERED_NOT_INVOICED");
    expect(k({ orderId: null }, "at")).toBe("DELIVERED_NOT_INVOICED");
    expect(k({ orderId: null, sentAt: null })).toBe("OTHER_DRAFT");
    expect(k({ orderId: "o-foreign", orderStatus: null })).toBe("OTHER_DRAFT"); // a foreign order joins nothing
    expect(k({ orderId: "o-1", orderStatus: "PARTIALLY_DELIVERED" })).toBe("OTHER_DRAFT");
    expect(() => k({ orderId: null, sentAt: null }, "at")).toThrow(/not read/);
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

describe("W-1475 S1: historical mode (`at`), SA-B B1/B7", () => {
  // America/Chicago: local midnight after 2026-10-31 (still CDT, UTC-5). The statement's day is 10-31.
  const AT = new Date("2026-11-01T05:00:00.000Z");
  const ZONE = "America/Chicago";
  const atScope = { ...scope, at: AT };
  /** `at` rides as a bound value (a Date or its ISO text), never as SQL text. */
  const bindsAt = (sql: Sql, at: Date) =>
    sql.values.some((v) =>
      v instanceof Date ? v.getTime() === at.getTime() : v === at.toISOString(),
    );

  it("`at` absent reads today's body unchanged: one call, the same SQL text and values", async () => {
    const { db, calls } = fakeDb([sqlRow()]);
    await readReceivables(db, { ...scope, customerIds: ["acme-1"] });
    expect(calls).toHaveLength(1);
    const today = receivablesSql("t-acme", ["acme-1"]);
    expect(calls[0].sql).toBe(today.sql);
    expect(calls[0].values).toEqual(today.values);
  });

  it("`at` present reads the historical body: ONE call, `at` bound, no NOW(), no updatedAt", async () => {
    const { db, calls } = fakeDb([]);
    await readReceivables(db, { ...atScope, customerIds: ["acme-1", "acme-2"] });
    expect(calls).toHaveLength(1);
    const hist = receivablesAtSql("t-acme", AT, ZONE, ["acme-1", "acme-2"]);
    expect(calls[0].sql).toBe(hist.sql);
    expect(calls[0].sql).not.toBe(receivablesSql("t-acme", ["acme-1", "acme-2"]).sql);
    expect(bindsAt(calls[0], AT)).toBe(true);
    expect(calls[0].values).toContain("t-acme");
    expect(calls[0].values).toContainEqual(["acme-1", "acme-2"]);
    expect(calls[0].sql).not.toContain(AT.toISOString());
    expect(calls[0].sql).not.toContain("2026-11-01");
    expect(calls[0].sql).not.toMatch(/NOW\(\)/i);
    expect(calls[0].sql).not.toMatch(/updatedAt/);
  });

  it("the historical body: issued before `at`, write-off by date, the order join tenant-scoped, paid at `at`", () => {
    const hist = receivablesAtSql("t-acme", AT, ZONE);
    expect(hist.sql).toMatch(/"i"\."issueDate"\s*</);
    expect(hist.sql).toMatch(/"i"\."writtenOffAt"\s*>=/);
    expect(hist.sql).toMatch(/"o"\."tenantId"\s*=/);
    expect(hist.sql).toContain(confirmedPaidAtSql("i", receivablesAtCut(AT, ZONE)).sql);
    expect(hist.sql).not.toContain(receivablesSql("t-acme").sql);
    expect(hist.sql).not.toMatch(/ANY\(/); // no customer filter unless asked
    expect(hist.sql).not.toMatch(/NOW\(\)|updatedAt/i);
    expect(hist.values.filter((v) => v === "t-acme").length).toBeGreaterThanOrEqual(2);
  });

  it("the day cut: instants against `at`, the calendar issueDate against the stamp of the day `at` begins", () => {
    expect(receivablesAtCut(AT, ZONE)).toEqual({
      at: AT,
      day: "2026-10-31",
      issuedBefore: new Date("2026-11-01T00:00:00.000Z"),
    });
    // the issue cutoff is the stamp 11-01T00:00Z, never the instant 11-01T05:00Z (a day late in Chicago)
    const hist = receivablesAtSql("t-acme", AT, ZONE);
    expect(hist.values).toContain("2026-11-01T00:00:00.000Z");
    expect(hist.sql).toMatch(/"i"\."issueDate"\s*<\s*\?::timestamp/);
    // east of UTC the stamp is the same day; with no zone, UTC
    expect(receivablesAtCut(new Date("2026-10-31T15:00:00.000Z"), "Asia/Tokyo")).toEqual({
      at: new Date("2026-10-31T15:00:00.000Z"),
      day: "2026-10-31",
      issuedBefore: new Date("2026-11-01T00:00:00.000Z"),
    });
    expect(receivablesAtCut(new Date("2026-11-01T00:00:00.000Z"), null).day).toBe("2026-10-31");
    // DST: the end of 2026-11-01 in Chicago is 06:00Z (CST), not 05:00Z
    expect(receivablesAtCut(new Date("2026-11-02T06:00:00.000Z"), ZONE).day).toBe("2026-11-01");
    expect(() => receivablesAtCut(new Date("2026-11-02T05:00:00.000Z"), ZONE)).toThrow(/midnight/);
    expect(() => receivablesAtCut(new Date(AT.getTime() + 1), ZONE)).toThrow(/midnight/);
    expect(() => receivablesAtSql("t-acme", new Date(AT.getTime() - 1), ZONE)).toThrow(/midnight/);
  });

  it("B1: a payment counts at `at` when collected before it AND (PAID now, or VOID with voidedAt ?? bouncedAt after `at`)", () => {
    const cut = receivablesAtCut(AT, ZONE);
    const paid = confirmedPaidAtSql("i", cut);
    // ruling (c): a collection typed as a day (exactly 00:00Z) is a stamp, cut like issueDate; else an instant
    expect(paid.sql).toMatch(
      /CASE WHEN (COALESCE\("i_p"\."settledAt", "i_p"\."paidAt"\)) = date_trunc\('day', \1\) THEN \1 < \?::timestamp ELSE \1 < \?::timestamp END/,
    );
    expect(paid.values).toContain("2026-11-01T00:00:00.000Z"); // the stamp cut, beside the instant `at`
    // half-open: a reversal AT `at` is on the next day, so the payment still counted at `at`
    expect(paid.sql).toMatch(/COALESCE\(\s*"i_p"\."voidedAt",\s*"i_p"\."bouncedAt"\s*\)\s*>=\s*\?/);
    expect(paid.values).toContain("PAID");
    expect(paid.values).toContain("VOID");
    expect(paid.values).not.toContain("PENDING");
    expect(paid.values).not.toContain("DRAFT");
    expect(bindsAt(paid, AT)).toBe(true);
    expect(paid.sql).not.toMatch(/NOW\(\)|updatedAt/i);
    expect(() => confirmedPaidAtSql("i x", cut)).toThrow(/alias/);
    expect(() => confirmedPaidAtSql("i", { ...cut, at: new Date("nope") })).toThrow();
  });

  /** The code of a read's refusal (the 500's body), or what came back when the refusal was not coded. */
  const codeOf = (p: Promise<unknown>) =>
    p.then(
      () => "resolved",
      (e) =>
        (e as { getResponse?: () => { code?: string } }).getResponse?.()?.code ??
        `uncoded: ${String(e)}`,
    );

  it("coded refusal RECEIVABLES_AT_NOT_DAY_END: `at` is not a local midnight in the zone (DST-safe), before any read", async () => {
    const { db, calls } = fakeDb([sqlRow()]);
    for (const at of [
      new Date("2026-11-01T00:00:00.000Z"), // UTC midnight, 19:00 CDT
      new Date(AT.getTime() + 1),
      new Date("2026-11-02T05:00:00.000Z"), // 23:00 CST: 11-01 ends at 06:00Z after the DST change
      new Date("nope"),
      "2026-11-01" as unknown as Date,
    ])
      expect(await codeOf(readReceivables(db, { ...scope, at }))).toBe(
        "RECEIVABLES_AT_NOT_DAY_END",
      );
    expect(calls).toHaveLength(0);
  });

  it("coded refusal RECEIVABLES_AT_NOT_PAST: a day end at or after `now`, before any read", async () => {
    const { db, calls } = fakeDb([sqlRow()]);
    expect(await codeOf(readReceivables(db, { ...scope, now: AT, at: AT }))).toBe(
      "RECEIVABLES_AT_NOT_PAST",
    );
    const dec2 = startOfLocalDay("2026-12-02", "America/Chicago");
    expect(await codeOf(readReceivables(db, { ...scope, at: dec2 }))).toBe(
      "RECEIVABLES_AT_NOT_PAST",
    );
    expect(calls).toHaveLength(0);
  });

  it("coded refusal RECEIVABLES_AT_ORDER_UNSUPPORTED: historical mode with order issuedNewestFirst, before any SQL", async () => {
    const { db, calls } = fakeDb([sqlRow()]);
    expect(await codeOf(readReceivables(db, { ...atScope, order: "issuedNewestFirst" }))).toBe(
      "RECEIVABLES_AT_ORDER_UNSUPPORTED",
    );
    expect(calls).toHaveLength(0);
    // the due order still reads historically, and today's body still takes newest-first
    await readReceivables(db, { ...atScope, order: "due" });
    await readReceivables(db, { ...scope, order: "issuedNewestFirst" });
    expect(calls).toHaveLength(2);
  });

  it("`at` at or after `now`, or not a valid Date, throws before any read", async () => {
    const { db, calls } = fakeDb([sqlRow()]);
    await expect(readReceivables(db, { ...scope, at: NOW })).rejects.toThrow(/\bat\b/);
    await expect(
      readReceivables(db, { ...scope, at: new Date(NOW.getTime() + 1) }),
    ).rejects.toThrow(/\bat\b/);
    await expect(readReceivables(db, { ...scope, at: new Date("nope") })).rejects.toThrow(/\bat\b/);
    await expect(
      readReceivables(db, { ...scope, at: "2026-11-01" as unknown as Date }),
    ).rejects.toThrow(/\bat\b/);
    // not the end of a tenant day: refused, never rounded to one
    await expect(
      readReceivables(db, { ...scope, at: new Date("2026-11-01T00:00:00.000Z") }),
    ).rejects.toThrow(/midnight/);
    expect(calls).toHaveLength(0);
  });

  it("T32 (unit half): every existing guard runs before any SQL in historical mode", async () => {
    const { db, calls } = fakeDb([sqlRow()]);
    await expect(readReceivables(db, { ...atScope, tenantId: "" })).rejects.toThrow(/tenant id/);
    await expect(
      readReceivables(db, { ...atScope, tenantContext: { getOrNull: () => "t-other" } }),
    ).rejects.toThrow(/differs/);
    await expect(readReceivables(db, { ...atScope, zone: undefined as never })).rejects.toThrow(
      /zone/,
    );
    await expect(readReceivables(db, { ...atScope, intervalDays: 0 })).rejects.toThrow(/interval/);
    const none = await readReceivables(db, { ...atScope, customerIds: [] });
    expect(none.rows).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it("T6: daysPastDue and the bucket are judged on the tenant day before `at` (10-31), not on `now`", async () => {
    const { db } = fakeDb([
      sqlRow({ id: "due-1031", dueDate: new Date("2026-10-31T00:00:00.000Z") }),
      sqlRow({ id: "due-1030", dueDate: new Date("2026-10-30T00:00:00.000Z") }),
      sqlRow({ id: "due-0831", dueDate: new Date("2026-08-31T00:00:00.000Z") }),
    ]);
    const { rows, summary } = await readReceivables(db, atScope);
    expect(rows.map((r) => [r.invoiceId, r.daysPastDue, r.bucket])).toEqual([
      ["due-1031", 0, "current"],
      ["due-1030", 1, "b1"],
      ["due-0831", 61, "b3"],
    ]);
    expect(summary.overdue).toBe(200);
  });

  it("kind at `at`: PAID and WRITTEN_OFF today were OWED then; a delivered DRAFT stays DELIVERED_NOT_INVOICED", async () => {
    const { db } = fakeDb([
      sqlRow({ id: "paid-now", status: "PAID", confirmedPaid: "60.00" }),
      sqlRow({ id: "wo-later", status: "WRITTEN_OFF", total: "80.00" }),
      sqlRow({ id: "open", status: "PARTIAL", total: "200.00", confirmedPaid: "95.00" }),
      sqlRow({ id: "draft", status: "DRAFT", orderStatus: "DELIVERED", total: "50.00" }),
    ]);
    const { rows, summary } = await readReceivables(db, atScope);
    expect(rows.map((r) => [r.invoiceId, r.kind, r.status, r.balance])).toEqual([
      ["paid-now", "OWED", "PAID", 40],
      ["wo-later", "OWED", "WRITTEN_OFF", 80],
      ["open", "OWED", "PARTIAL", 105],
      ["draft", "DELIVERED_NOT_INVOICED", "DRAFT", 50],
    ]);
    expect(rows.find((r) => r.invoiceId === "draft")?.bucket).toBeNull();
    expect(summary.owed).toBe(225);
    expect(summary.deliveredNotInvoiced).toBe(50);
    expect(summary.openBalance).toBe(275);
  });

  it("today's mapper is unchanged: a PAID row still throws in the default body", async () => {
    const { db } = fakeDb([sqlRow({ status: "PAID" })]);
    await expect(readReceivables(db, scope)).rejects.toThrow(/not read/);
  });
});
