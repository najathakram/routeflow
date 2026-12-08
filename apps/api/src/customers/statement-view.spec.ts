import { POLICY_REGISTRY } from "../policy/policy-registry";
import { buildStatementView, statementGroupingOf, StatementViewService } from "./statement-view";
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
    expect(view.asOf).toBe("2026-12-06");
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

  it("an activity statement is refused with a coded 400 before any read (until PR-A2)", async () => {
    await expect(
      buildStatementView(
        { db: {} as any, tenantContext: ctx },
        {
          ...base,
          opts: { kind: "ACTIVITY", from: "2026-11-01", to: "2026-11-30" },
          grouping: "status",
        },
      ),
    ).rejects.toMatchObject({ response: { code: "STATEMENT_OPTION_NOT_AVAILABLE" } });
    expect(read).not.toHaveBeenCalled();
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

  it("PB5: the pdf takes the OPEN options it renders; every option it does not render keeps its coded 400", () => {
    const svc = new StatementViewService({ getTenantId: () => "tenant-a" } as any, {} as any);
    expect(() => svc.refuseUntilRendered({})).not.toThrow();
    expect(() => svc.refuseUntilRendered({ kind: "OPEN" })).not.toThrow();
    expect(() => svc.refuseUntilRendered({ kind: "OPEN", asOf: "2026-11-30" })).not.toThrow();
    for (const opts of [
      { kind: "ACTIVITY" as const },
      { from: "2026-11-01" },
      { to: "2026-11-30" },
      { kind: "ACTIVITY" as const, from: "2026-11-01", to: "2026-11-30" },
    ]) {
      expect(() => svc.refuseUntilRendered(opts)).toThrow(
        expect.objectContaining({
          response: expect.objectContaining({ code: "STATEMENT_OPTION_NOT_AVAILABLE" }),
        }),
      );
    }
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
