import { listInvoices, type InvoiceListDeps } from "./invoice-list";

/** W-3656: "What was sold" on a list row: one read of the lines for the page, staff only, no other business's name. */
const POD = "Acme Pod 30K 5-CT";
const line = (
  invoiceId: string,
  description: string,
  qty: number,
  product: object | null = {},
) => ({
  ...{ id: `${invoiceId}-${description}`, invoiceId, description, qty, unitsPerBox: 1 },
  ...{ productId: product && description, systemKind: null, createdAt: null },
  product: product && {
    ...{ id: description, name: description, unit: "each", unitsPerBox: 1, tenantId: "t1" },
    ...{ variantName: null, parentProductId: null, parent: null, ...product },
  },
});
function harness(ids: string[], written: object[]) {
  const lines = written.map((l, position) => ({ ...l, position }));
  const invoices = ids.map((id) => ({
    id,
    status: "SENT",
    total: 10,
    dueDate: null,
    payments: [],
  }));
  const readLines = jest.fn().mockResolvedValue(lines);
  const db = {
    invoice: { findMany: async () => invoices, count: async () => invoices.length },
    invoiceItem: { findMany: readLines },
    customer: { findFirst: async () => ({ id: "c1" }), findMany: async () => [] },
  };
  const productLines = [{ name: POD, products: [`${POD} - Mint`, `${POD} - Grape`] }];
  const getAll = jest
    .fn()
    .mockResolvedValue({ "invoice.productLines": JSON.stringify(productLines) });
  const deps = {
    prisma: { forTenant: () => db, getTenantId: () => "t1", $queryRaw: async () => [] },
    systemConfig: { getAll },
    resolveTenantInvoiceDefaults: async () => ({ timezone: null }),
  } as unknown as InvoiceListDeps;
  const list = async (query: object = { withSold: true }, user: object = { role: "OPERATOR" }) =>
    (await listInvoices(deps, query as never, user as never)).data as Array<{ sold?: unknown }>;
  const rows = async (query?: object) =>
    (await list(query)).map((r) =>
      (r.sold as { name: string; headline: string }[] | undefined)?.map(
        (s) => `${s.name}: ${s.headline}`,
      ),
    );
  return { list, rows, readLines, getAll };
}
const sale = [
  line("i1", `${POD} - Mint`, 20),
  line("i1", `${POD} - Grape`, 5),
  line("i1", "Acme Bolt", 3),
  line("i1", "Delivery", 1, null),
];

describe("W-3656 what was sold, on the invoice list", () => {
  it("each product and its count; a charge last; an invoice with no line has an empty list", async () => {
    expect(await harness(["i1", "i2"], sale).rows()).toEqual([
      [`${POD}: 25 pcs`, "Acme Bolt: 3 pcs", "Other lines: 1 line"],
      [],
    ]);
  });

  it("20 invoices: one read of the lines, naming the tenant", async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `i${i}`);
    const h = harness(ids, sale);
    await h.rows();
    expect(h.readLines).toHaveBeenCalledTimes(1);
    expect(h.readLines.mock.calls[0][0].where).toEqual({ tenantId: "t1", invoiceId: { in: ids } });
  });

  it.each([
    ["not asked for", {}, { role: "TENANT_ADMIN" }],
    ["a customer", { withSold: true }, { role: "CUSTOMER", sub: "u1" }],
    ["the buyer portal", { withSold: true }, { role: "OPERATOR", type: "BUYER" }],
  ])("%s: no key, no read", async (_name, query, user) => {
    const h = harness(["i1"], sale);
    expect((await h.list(query, user))[0]).not.toHaveProperty("sold");
    expect(h.readLines).not.toHaveBeenCalled();
    expect(h.getAll).not.toHaveBeenCalled();
  });

  it("the products a search was for come first, every word on one line", async () => {
    const lines = [line("i1", "Acme Bolt", 3), line("i1", "Acme Tea Mint", 1), ...sale.slice(0, 2)];
    expect(await harness(["i1"], lines).rows({ withSold: true, search: "MINT pod" })).toEqual([
      [`${POD}: 25 pcs`, "Acme Bolt: 3 pcs", "Acme Tea Mint: 1 pc"],
    ]);
  });

  it("a flavor reads with its family; a family of another business is named nowhere", async () => {
    const flavor = (tenantId: string) => ({
      ...{ name: "Mint", variantName: "Mint", parentProductId: "f" },
      parent: { name: "Acme Shot", tenantId },
    });
    expect(await harness(["i1"], [line("i1", "a", 2, flavor("t1"))]).rows()).toEqual([
      ["Acme Shot - Mint: 2 pcs"],
    ]);
    expect(await harness(["i1"], [line("i1", "a", 2, flavor("t2"))]).rows()).toEqual([
      ["Mint: 2 pcs"],
    ]);
  });

  it("a product that couldn't be read: no answer for that invoice only", async () => {
    const lines = [...sale, line("i2", "Acme Nut", 1, { name: null }), line("i2", "Acme Bolt", 1)];
    const [one, two] = await harness(["i1", "i2"], lines).rows();
    expect([one?.length, two]).toEqual([3, undefined]);
  });
});
