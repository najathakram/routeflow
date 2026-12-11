import { listInvoices, type InvoiceListDeps } from "./invoice-list";

/**
 * W-1949: every list row carries `movedFrom` ({ customerId, businessName } or null), read in one batch for the page. A
 * CUSTOMER caller (a buyer) never gets it and the query never runs for them: it would name another customer.
 */
function harness(rows: unknown[], auditRows: unknown[]) {
  const auditFindMany = jest.fn().mockResolvedValue(auditRows);
  const db = {
    invoice: {
      findMany: jest.fn().mockResolvedValue(rows),
      count: jest.fn().mockResolvedValue(rows.length),
    },
    auditLog: { groupBy: jest.fn().mockResolvedValue([]), findMany: auditFindMany },
    customer: {
      findMany: jest.fn().mockResolvedValue([{ id: "a", businessName: "Acme Foods" }]),
      findFirst: jest.fn().mockResolvedValue({ id: "b" }),
    },
  };
  const prisma = { forTenant: () => db, getTenantId: () => "t1", $queryRaw: jest.fn() };
  const deps = {
    prisma,
    resolveTenantInvoiceDefaults: async () => ({ timezone: null }),
  } as unknown as InvoiceListDeps;
  return { deps, auditFindMany };
}
/** Whether any audit read asked for move rows. */
const movesAsked = (h: { auditFindMany: jest.Mock }) =>
  h.auditFindMany.mock.calls.some((c) => c[0].where.action.in.includes("invoice.customer-changed"));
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
  action: "invoice.customer-changed",
  createdAt: new Date("2026-12-01T10:00:00Z"),
  meta: { v: 1, before: { customerId: "a" }, after: { customerId: "b" } },
};

describe("W-1949 list rows carry movedFrom", () => {
  it("a moved-in invoice names its old customer; the others are null", async () => {
    const h = harness([inv("i1"), inv("i2")], [moved]);
    const out = (await listInvoices(h.deps, {} as never, { role: "TENANT_ADMIN" } as never)) as any;
    expect(out.data[0].movedFrom).toEqual({ customerId: "a", businessName: "Acme Foods" });
    expect(out.data[1].movedFrom).toBeNull();
    expect(h.auditFindMany).toHaveBeenCalledTimes(1);
  });

  it("a CUSTOMER caller gets no movedFrom and no move query", async () => {
    const h = harness([inv("i1")], [moved]);
    const out = (await listInvoices(
      h.deps,
      {} as never,
      { role: "CUSTOMER", sub: "u1" } as never,
    )) as any;
    expect(out.data[0]).not.toHaveProperty("movedFrom");
    expect(movesAsked(h)).toBe(false);
  });

  it("no tenant id: no label and no move query", async () => {
    const h = harness([inv("i1")], [moved]);
    (h.deps.prisma as any).getTenantId = () => null;
    const out = (await listInvoices(h.deps, {} as never, { role: "TENANT_ADMIN" } as never)) as any;
    expect(out.data[0]).not.toHaveProperty("movedFrom");
    expect(movesAsked(h)).toBe(false);
  });
});
