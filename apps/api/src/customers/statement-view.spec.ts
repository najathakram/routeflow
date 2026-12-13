import { POLICY_REGISTRY } from "../policy/policy-registry";
import {
  buildStatementView,
  statementGroupingOf,
  StatementViewService,
  type StatementOpenView,
} from "./statement-view";
import { summarizeReceivables } from "@routeflow/pricing";
import { readReceivables } from "../receivables/receivables-reader";

jest.mock("../receivables/receivables-reader", () => ({ readReceivables: jest.fn() }));
jest.mock("../common/tenant-time-zone", () => ({ tenantTimeZone: jest.fn(async () => "UTC") }));

const read = readReceivables as jest.Mock;
const NOW = new Date("2026-12-06T15:00:00.000Z");

function row(over: Record<string, unknown> = {}) {
  return {
    invoiceId: "inv-1",
    invoiceNumber: "INV-1",
    customerId: "cust-1",
    kind: "OWED",
    total: 100,
    confirmedPaid: 0,
    balance: 100,
    dueDate: new Date("2026-11-01T00:00:00.000Z"),
    issueDate: new Date("2026-10-01T00:00:00.000Z"),
    daysPastDue: 35,
    ...over,
  };
}

const policiesOf = (value: unknown) => ({ resolve: jest.fn().mockResolvedValue(value) });
const ctx = { getOrNull: () => "tenant-a" };

beforeEach(() => read.mockReset());

describe("invoicing.statementGrouping policy", () => {
  it("is a TENANT enum of status|aging that defaults to status", () => {
    const e = POLICY_REGISTRY.find((p) => p.key === "invoicing.statementGrouping") as any;
    expect(e.default).toBe("status");
    expect(e.scopes).toEqual(["TENANT"]);
    expect(e.schema.safeParse("aging").success).toBe(true);
    expect(e.schema.safeParse("month").success).toBe(false);
  });

  it("resolves for the given tenant, and falls back to status on a value it does not know", async () => {
    const good = policiesOf("aging");
    await expect(statementGroupingOf(good, "tenant-a")).resolves.toBe("aging");
    expect(good.resolve).toHaveBeenCalledWith("tenant-a", "invoicing.statementGrouping");
    await expect(statementGroupingOf(policiesOf("weekly"), "tenant-a")).resolves.toBe("status");
  });
});

describe("buildStatementView", () => {
  const base = { tenantId: "tenant-a", customerId: "cust-1", zone: "UTC", now: NOW };

  it("reads only this customer of this tenant, today's body when the day is today", async () => {
    read.mockResolvedValue({ rows: [row()], summary: {} });
    const view = await buildStatementView(
      { db: {} as any, tenantContext: ctx },
      {
        ...base,
        opts: {},
        grouping: "status",
      },
    );
    const scope = read.mock.calls[0][1];
    expect(scope).toMatchObject({ tenantId: "tenant-a", customerIds: ["cust-1"], zone: "UTC" });
    expect(scope.at).toBeUndefined();
    expect(view.kind).toBe("OPEN");
    expect((view as StatementOpenView).asOf).toBe("2026-12-06");
    expect(view.sections.map((s) => s.key)).toEqual(["unpaid"]);
    expect(view.totalDue).toBe(100);
  });

  it("reads the past day's body for an earlier asOf, at the end of that day", async () => {
    read.mockResolvedValue({ rows: [row()], summary: {} });
    await buildStatementView(
      { db: {} as any, tenantContext: ctx },
      {
        ...base,
        opts: { asOf: "2026-11-30" },
        grouping: "aging",
      },
    );
    expect(read.mock.calls[0][1].at).toEqual(new Date("2026-12-01T00:00:00.000Z"));
  });

  it("groups by the policy: a part-paid row is partly_paid by status and b2 by aging", async () => {
    const r = row({ total: 100.1, confirmedPaid: 40.05, balance: 60.05, daysPastDue: 40 });
    read.mockResolvedValue({ rows: [r], summary: {} });
    const deps = { db: {} as any, tenantContext: ctx };
    const status = await buildStatementView(deps, { ...base, opts: {}, grouping: "status" });
    expect(status.sections.map((s) => s.key)).toEqual(["partly_paid"]);
    expect(status.totalDue).toBe(60.05);
    const aging = await buildStatementView(deps, { ...base, opts: {}, grouping: "aging" });
    expect(aging.grouping).toBe("aging");
    expect(aging.sections).toHaveLength(1);
    expect(aging.sections[0].key).not.toBe("partly_paid");
  });

  describe("ACTIVITY (W-1989)", () => {
    const day = (d: string) => new Date(`${d}T00:00:00.000Z`);
    const paid = (amount: number, at: string, over: Record<string, unknown> = {}) => ({
      amount,
      status: "PAID",
      method: "CHECK",
      reference: null,
      paidAt: new Date(at),
      settledAt: null,
      voidedAt: null,
      bouncedAt: null,
      ...over,
    });
    const invoice = (id: string, total: number, issue: string, payments: any[] = []) => ({
      id,
      invoiceNumber: id.toUpperCase(),
      status: "SENT",
      total,
      issueDate: day(issue),
      dueDate: day("2026-12-31"),
      writtenOffAt: null,
      payments,
    });
    // INV-1: 100.00 issued before the period, 40.00 paid in it (60.00 still owed); INV-2: 50.00 issued and paid in it
    const invoices = [
      invoice("inv-1", 100, "2026-10-05", [paid(40, "2026-11-10T15:00:00Z")]),
      invoice("inv-2", 50, "2026-11-03", [paid(50, "2026-11-04T15:00:00Z")]),
    ];
    const owed = row({ total: 100, confirmedPaid: 40, balance: 60, daysPastDue: 0 });
    const period = { kind: "ACTIVITY" as const, from: "2026-11-01", to: "2026-11-30" };
    // the reader answers the period's start (R-613's third check) with `opening`, every other read with `closing`
    const run = (
      opts: any,
      rows: any[] = [owed],
      closing = 60,
      source = invoices,
      opening = 100,
    ) => {
      read.mockImplementation(async (_db: unknown, o: { at?: Date }) => ({
        rows,
        summary: {
          ...summarizeReceivables(rows as any),
          openBalance:
            o.at && o.at.toISOString() === `${opts.from}T00:00:00.000Z` ? opening : closing,
        },
      }));
      return buildStatementView(
        {
          db: {} as any,
          tenantContext: ctx,
          activityInvoices: jest.fn().mockResolvedValue(source),
        },
        { ...base, opts, grouping: "status" },
      ) as Promise<any>;
    };

    it("the refusal is gone: opening + activity = closing = the reader's balance at the period's end", async () => {
      const v = await run(period);
      expect(v.kind).toBe("ACTIVITY");
      expect(v).toMatchObject({ from: "2026-11-01", to: "2026-11-30" });
      expect(v.ledger).toMatchObject({ opening: 100, charges: 50, payments: 90, closing: 60 });
      expect(v.ledger.opening + v.ledger.charges - v.ledger.payments).toBe(v.ledger.closing);
      expect(v.ledger.closing).toBe(v.totalDue);
      // the window ended before now: the reader reads the end of 11-30, the same read the as-of statement makes
      expect(read.mock.calls[0][1].at).toEqual(new Date("2026-12-01T00:00:00.000Z"));
    });

    it("lists the open rows (older ones as 'Open from before') and the settled rows issued in the period as Paid", async () => {
      const v = await run(period);
      const byKey = Object.fromEntries(
        v.sections.map((s: any) => [s.key, s.rows.map((r: any) => r.invoiceId)]),
      );
      expect(byKey).toEqual({ open_before: ["inv-1"], paid: ["inv-2"] });
      const paidSection = v.sections.find((s: any) => s.key === "paid");
      expect(paidSection.totals).toEqual({ original: 50, paid: 50, remaining: 0 });
      expect(v.totalDue).toBe(60); // a Paid row adds nothing to what is due
    });

    it("an empty window: no lines, the opening is the closing, nothing invented", async () => {
      const v = await run(
        { ...period, from: "2026-12-01", to: "2026-12-05" },
        [owed],
        60,
        [invoice("inv-1", 100, "2026-10-05", [paid(40, "2026-11-10T15:00:00Z")])],
        60,
      );
      expect(v.ledger.lines).toEqual([]);
      expect(v.ledger).toMatchObject({ opening: 60, closing: 60 });
      expect(v.sections.map((s: any) => s.key)).toEqual(["open_before"]);
    });

    it("a period that ends today reads today's body, never a historical one", async () => {
      await run({ kind: "ACTIVITY", from: "2026-12-01" }, [owed], 60, invoices, 60);
      expect(read.mock.calls[0][1].at).toBeUndefined();
    });

    it("a gap between the events and the reader's balance is a coded 500, never a plug line", async () => {
      await expect(run(period, [owed], 60.01)).rejects.toMatchObject({
        response: { code: "STATEMENT_LEDGER_MISMATCH", expected: 60.01, computed: 60 },
      });
    });

    it("a rebuilt opening that is not the reader's own balance at the period's start is a coded 500 (R-613)", async () => {
      await expect(run(period, [owed], 60, invoices, 100.01)).rejects.toMatchObject({
        response: { code: "STATEMENT_LEDGER_OPENING_MISMATCH", expected: 100.01, computed: 100 },
      });
    });

    it("bad options still refuse before any read", async () => {
      await expect(
        run({ kind: "ACTIVITY", from: "2026-11-30", to: "2026-11-01" }),
      ).rejects.toMatchObject({ response: { code: "STATEMENT_RANGE_INVERTED" } });
      expect(read).not.toHaveBeenCalled();
    });
  });

  it("never lists an undelivered draft, and today's totalDue is the reader's open balance", async () => {
    const rows = [
      row(),
      row({ invoiceId: "inv-2", kind: "DELIVERED_NOT_INVOICED", balance: 25, total: 25 }),
      row({ invoiceId: "inv-3", kind: "OTHER_DRAFT", balance: 70, total: 70 }),
    ];
    read.mockResolvedValue({ rows, summary: {} });
    const view = await buildStatementView(
      { db: {} as any, tenantContext: ctx },
      {
        ...base,
        opts: {},
        grouping: "aging",
      },
    );
    const ids = view.sections.flatMap((s) => s.rows.map((r) => r.invoiceId));
    expect(ids.sort()).toEqual(["inv-1", "inv-2"]);
    expect(view.totalDue).toBe(summarizeReceivables(rows as any).openBalance);
    expect(view.totalDue).toBe(125);
  });

  it("refuses options of the other kind with a coded 400 before any read", async () => {
    await expect(
      buildStatementView(
        { db: {} as any, tenantContext: ctx },
        {
          ...base,
          opts: { kind: "OPEN", from: "2026-11-01" },
          grouping: "status",
        },
      ),
    ).rejects.toMatchObject({ response: { code: "STATEMENT_OPTION_MISMATCH" } });
    expect(read).not.toHaveBeenCalled();
  });
});

describe("StatementViewService", () => {
  it("refuses a call with no tenant context", async () => {
    const svc = new StatementViewService(
      { getTenantId: () => null } as any,
      policiesOf("status") as any,
    );
    await expect(svc.forCustomer("cust-1", {})).rejects.toThrow(/tenant/i);
  });

  it("resolves the grouping for the request's tenant and reads that tenant only", async () => {
    read.mockResolvedValue({ rows: [], summary: {} });
    const policies = policiesOf("aging");
    const svc = new StatementViewService({ getTenantId: () => "tenant-a" } as any, policies as any);
    const view = await svc.forCustomer("cust-1", {});
    expect(policies.resolve).toHaveBeenCalledWith("tenant-a", "invoicing.statementGrouping");
    expect(read.mock.calls[0][1].tenantId).toBe("tenant-a");
    expect(view.grouping).toBe("aging");
    expect(view.sections).toEqual([]);
  });
});
