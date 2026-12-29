import { plainToInstance } from "class-transformer";
import { listInvoices, type InvoiceListDeps } from "./invoice-list";
import { ListInvoicesDto } from "./dto/list-invoices.dto";

/** W-3532: what the list asks the database for. The rows it finds are in invoice-list-product-search.db.spec.ts. */
async function whereFor(query: Record<string, unknown>, user: Record<string, unknown>) {
  const findMany = jest.fn().mockResolvedValue([]);
  const db = {
    invoice: { findMany, count: jest.fn().mockResolvedValue(0) },
    customer: { findFirst: jest.fn().mockResolvedValue({ id: "c1" }) },
    auditLog: { groupBy: jest.fn().mockResolvedValue([]) },
  };
  const deps = {
    prisma: { forTenant: () => db, getTenantId: () => "t1", $queryRaw: jest.fn() },
    resolveTenantInvoiceDefaults: async () => ({ timezone: null }),
  } as unknown as InvoiceListDeps;
  await listInvoices(deps, plainToInstance(ListInvoicesDto, query), user as never);
  return findMany.mock.calls[0][0].where;
}
const staff = { sub: "u", role: "OPERATOR" };
const on = { searchProducts: "true" };

describe("invoice list: product words in the search (W-3532)", () => {
  it("staff with the flag: one line of this business holds every word", async () => {
    const where = await whereFor({ search: " mint  pod ", ...on }, staff);
    const word = (contains: string) => {
      const has = { contains, mode: "insensitive" };
      const parent = { tenantId: "t1", name: has };
      return { OR: [{ description: has }, { product: { name: has } }, { product: { parent } }] };
    };
    expect(where.OR).toHaveLength(4);
    expect(where.OR[3]).toEqual({
      items: { some: { tenantId: "t1", AND: [word("mint"), word("pod")] } },
    });
  });

  it("reads the first 8 words", async () => {
    const where = await whereFor({ search: "a b c d e f g h i j", ...on }, staff);
    expect(where.OR[3].items.some.AND).toHaveLength(8);
  });

  it.each([
    ["marks on their own use up none of the 8", "a - b & c - d - e f g h i", "a b c d e f g h"],
    ["marks around a word don't count", 'pod, (plum) "mint". #7 é!', "pod plum mint 7 é"],
    [
      "marks inside a word stay",
      "3.5 x-2 S'mores, ZPC-001 INV-1042",
      "3.5 x-2 S'mores ZPC-001 INV-1042",
    ],
  ])("%s", async (_name, search, words) => {
    const where = await whereFor({ search, ...on }, staff);
    expect(
      where.OR[3].items.some.AND.map(
        (w: { OR: { description: { contains: string } }[] }) => w.OR[0].description.contains,
      ).join(" "),
    ).toBe(words);
    // The number, customer and tracking branches still read the text as typed.
    expect(where.OR[1].invoiceNumber.contains).toBe(search);
  });

  it.each([
    ["staff without the flag", { search: "mint pod" }, staff],
    ["a search with no letter", { search: "1042", ...on }, staff],
    ["a search with only marks", { search: " - & ", ...on }, staff],
    ["a CUSTOMER with the flag", { search: "mint", ...on }, { sub: "u", role: "CUSTOMER" }],
    ["the buyer portal", { search: "mint", ...on }, { ...staff, type: "BUYER" }],
  ])("%s: no product search", async (_name, query, user) => {
    const where = await whereFor(query, user);
    expect(where.OR).toHaveLength(3);
    expect(JSON.stringify(where)).not.toContain("items");
  });
});
