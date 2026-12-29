import { listInvoices, type InvoiceListDeps } from "./invoice-list";

/**
 * W-1949: every staff list row carries `movedFrom` ({ customerId, businessName } or null), read in one batch for the page.
 * A buyer (a CUSTOMER caller, or the buyer portal's OPERATOR pseudo-user, `type: "BUYER"`) never gets it, and neither the
 * move rows nor the customer names are read for them: it would name another customer.
 */
const MOVE = "invoice.customer-changed";
function harness(rows: unknown[], auditRows: unknown[]) {
  const queryRaw = jest.fn().mockResolvedValue(auditRows);
  const customerFindMany = jest.fn().mockResolvedValue([{ id: "a", businessName: "Acme Foods" }]);
  const db = {
    invoice: {
      findMany: jest.fn().mockResolvedValue(rows),
      count: jest.fn().mockResolvedValue(rows.length),
    },
    auditLog: { groupBy: jest.fn().mockResolvedValue([]) },
    customer: { findMany: customerFindMany, findFirst: jest.fn().mockResolvedValue({ id: "b" }) },
  };
  const prisma = { forTenant: () => db, getTenantId: () => "t1", $queryRaw: queryRaw };
  const deps = {
    prisma,
    resolveTenantInvoiceDefaults: async () => ({ timezone: null }),
  } as unknown as InvoiceListDeps;
  return { deps, queryRaw, customerFindMany, db };
}
const inv = (id: string) => ({
  id,
  customerId: "b",
  status: "SENT",
  total: 10,
  dueDate: new Date("2026-12-20T00:00:00.000Z"),
  payments: [],
  customer: { id: "b", businessName: "Acme Deli" },
  order: null,
});
const moved = {
  entityId: "i1",
  action: MOVE,
  createdAt: new Date("2026-12-01T10:00:00Z"),
  fromId: "a",
  toId: "b",
  paidBy: null,
  undoOf: null,
  rn: 1,
};
const movesAsked = (h: { queryRaw: jest.Mock }) =>
  h.queryRaw.mock.calls.some((c) => (c[0].values as unknown[]).includes(MOVE));

describe("W-1949 list rows carry movedFrom", () => {
  it("a moved-in invoice names its old customer; the others are null", async () => {
    const h = harness([inv("i1"), inv("i2")], [moved]);
    const out = (await listInvoices(h.deps, {} as never, { role: "TENANT_ADMIN" } as never)) as any;
    expect(out.data[0].movedFrom).toEqual({ customerId: "a", businessName: "Acme Foods" });
    expect(out.data[1].movedFrom).toBeNull();
    expect(h.queryRaw).toHaveBeenCalledTimes(1);
  });

  it("a CUSTOMER caller gets no movedFrom, no move rows and no name read", async () => {
    const h = harness([inv("i1")], [moved]);
    const out = (await listInvoices(
      h.deps,
      {} as never,
      { role: "CUSTOMER", sub: "u1" } as never,
    )) as any;
    expect(out.data[0]).not.toHaveProperty("movedFrom");
    expect(movesAsked(h)).toBe(false);
    expect(h.customerFindMany).not.toHaveBeenCalled();
  });

  it("the buyer portal's OPERATOR pseudo-user (type BUYER) gets no move rows and no name read either", async () => {
    const h = harness([inv("i1")], [moved]);
    const out = (await listInvoices(
      h.deps,
      {} as never,
      {
        role: "OPERATOR",
        type: "BUYER",
        sub: "",
      } as never,
    )) as any;
    expect(out.data[0]).not.toHaveProperty("movedFrom");
    expect(movesAsked(h)).toBe(false);
    expect(h.customerFindMany).not.toHaveBeenCalled();
  });

  it("W-3600 C5: each row says whether it was emailed, from the same one History read", async () => {
    const row = (id: string, sentAt: string | null) => ({
      ...inv(id),
      sentAt: sentAt && new Date(`${sentAt}T12:00:00Z`),
    });
    const rows = [row("mail", "2026-12-28"), row("issued", "2026-12-28")];
    rows.push(row("old", "2026-10-01"), row("import", null));
    const h = harness(rows, [{ ...moved, entityId: "mail", action: "invoice.emailed" }]);
    const out = (await listInvoices(h.deps, {} as never, { role: "TENANT_ADMIN" } as never)) as any;
    expect(out.data.map((r: any) => r.emailed)).toEqual([true, false, true, false]);
    expect(h.queryRaw).toHaveBeenCalledTimes(1);
  });

  it.each([
    { role: "CUSTOMER", sub: "u1" },
    { role: "OPERATOR", type: "BUYER", sub: "" },
  ])(
    "W-3600 C6: a customer's own list has no `emailed` and does not ask for it: %j",
    async (who) => {
      const h = harness([inv("i1")], []);
      const out = (await listInvoices(h.deps, {} as never, who as never)) as any;
      expect(out.data[0]).not.toHaveProperty("emailed");
      expect(JSON.stringify(h.queryRaw.mock.calls)).not.toContain("invoice.emailed");
    },
  );

  it("no tenant id: no label, no move query, and revisedAt still reads through the tenant client", async () => {
    const h = harness([inv("i1")], [moved]);
    (h.deps.prisma as any).getTenantId = () => null;
    const out = (await listInvoices(h.deps, {} as never, { role: "TENANT_ADMIN" } as never)) as any;
    expect(out.data[0]).not.toHaveProperty("movedFrom");
    expect(h.queryRaw).not.toHaveBeenCalled();
    expect(h.db.auditLog.groupBy).toHaveBeenCalledTimes(1);
  });
});
