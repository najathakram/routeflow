import { InvoicesService } from "../invoices/invoices.service";

/**
 * W-1949: a page of the invoices list that holds moved-in invoices makes EXACTLY 5 calls, whatever the number of moved
 * rows or customers (invoice rows, the count, the one audit read, the one customer-name read, and the page's one other
 * read). The page with no move stays at the pinned 4 in `list-query-count.spec.ts`. New assertion; that pin is untouched.
 */
async function callsFor(n: number): Promise<number> {
  const calls: string[] = [];
  const rows = Array.from({ length: n }, (_v, i) => ({
    id: `i${i}`,
    customerId: "b",
    invoiceNumber: `INV-${i}`,
    status: "SENT",
    total: 100,
    subtotal: 100,
    discount: 0,
    issueDate: new Date("2026-11-01T00:00:00Z"),
    dueDate: new Date("2026-12-01T00:00:00Z"),
    payments: [],
    customer: { id: "b", businessName: "Acme Store" },
    order: null,
  }));
  // Every invoice was moved in from its own old customer (a different one per row).
  const moves = rows.map((r, i) => ({
    entityId: r.id,
    action: "invoice.customer-changed",
    createdAt: new Date("2026-12-02T00:00:00Z"),
    meta: { v: 1, before: { customerId: `a${i}` }, after: { customerId: "b" } },
  }));
  const names = rows.map((_r, i) => ({ id: `a${i}`, businessName: `Acme Old ${i}` }));
  const model = (name: string) =>
    new Proxy(
      {},
      {
        get: (_t, method: string) => async () => {
          calls.push(`${name}.${method}`);
          if (name === "invoice" && method === "findMany") return rows;
          if (name === "invoice" && method === "count") return rows.length;
          if (name === "auditLog" && method === "findMany") return moves;
          if (name === "customer" && method === "findMany") return names;
          if (method === "findMany") return [];
          if (method === "groupBy") return [];
          if (method === "aggregate") return { _sum: {}, _count: 0 };
          return null;
        },
      },
    );
  const models = new Map<string, unknown>();
  const prisma: Record<string | symbol, unknown> = new Proxy(
    {},
    {
      get: (_t, prop: string | symbol) => {
        if (typeof prop !== "string") return undefined;
        if (prop === "getTenantId") return () => "tenant-1";
        if (prop === "forTenant") return () => prisma;
        if (prop === "then") return undefined;
        if (prop.startsWith("$")) {
          return async () => {
            calls.push(prop);
            return [];
          };
        }
        if (!models.has(prop)) models.set(prop, model(prop));
        return models.get(prop);
      },
    },
  );
  const svc = Object.create(InvoicesService.prototype) as InvoicesService;
  Object.assign(svc, { prisma });
  const out = (await svc.findAll(
    { page: 1, limit: 200 } as never,
    {
      role: "TENANT_ADMIN",
    } as never,
  )) as { data: Array<{ movedFrom?: { businessName: string } | null }> };
  expect(out.data.every((r, i) => r.movedFrom?.businessName === `Acme Old ${i}`)).toBe(true);
  return calls.length;
}

describe("InvoicesService.findAll with moved-in invoices (W-1949)", () => {
  it("makes exactly 5 calls for 2 moved invoices from different customers, and the same for 200", async () => {
    expect(await callsFor(2)).toBe(5);
    expect(await callsFor(200)).toBe(5);
  });
});
