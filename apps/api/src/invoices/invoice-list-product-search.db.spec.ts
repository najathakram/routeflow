import { describeDb } from "../common/testing/db-spec";
import { issuedEditDbHarness } from "./testing/issued-edit-db-harness";

jest.mock("./invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

/** W-3532, real Postgres: which invoices a product search finds. Throwaway `qa-w3532-*` tenants, dummy data. */
describeDb("W-3532: find the invoice that had a product - real Postgres", () => {
  const h = issuedEditDbHarness("w3532", "invoice-list-product-search.db.spec.ts");
  let mine: Awaited<ReturnType<typeof h.seed>>;
  let secondCustomerId: string;

  const make = (
    invoiceNumber: string,
    lines: { description: string; productId?: string; tenantId?: string }[],
    extra: { customerId?: string; status?: "SENT" | "PAID" } = {},
  ) =>
    h.ctx.prisma.invoice.create({
      data: {
        tenantId: mine.tenantId,
        customerId: mine.customerId,
        invoiceNumber,
        status: "SENT",
        subtotal: 10,
        total: 10,
        ...extra,
        items: {
          create: lines.map((l) => ({
            tenantId: mine.tenantId,
            qty: 1,
            unitPrice: 10,
            subtotal: 10,
            ...l,
          })),
        },
      },
    });

  beforeAll(async () => {
    const { prisma } = h.ctx;
    mine = await h.seed("mine", { status: "SENT" });
    const otherTenantId = await h.newTenant("other");
    const { tenantId } = mine;
    const login = `${tenantId}-second`;
    const user = await prisma.user.create({
      data: { tenantId, username: login, email: `${login}@example.invalid`, role: "CUSTOMER" },
    });
    const second = await prisma.customer.create({
      data: { tenantId, userId: user.id, businessName: "Acme Second", contactName: "Acme" },
    });
    secondCustomerId = second.id;
    await make("INV-A", [{ description: "Acme Pod 30K 5-CT - Mint" }]);
    await make("INV-B", [{ description: "Acme Pod - Lime" }, { description: "Acme Bar - Grape" }]);
    await make("INV-1042", [{ description: "Acme Case" }]);
    await make("INV-C", [{ description: "Acme 1042 Bolt" }]);
    await make("INV-D", [{ description: "12 oz can", productId: mine.product.id }]);
    await make("INV-E", [{ description: "Acme Pod - Mint" }], { customerId: secondCustomerId });
    await make("INV-F", [{ description: "Acme Pod - Mint" }], { status: "PAID" });
    await make("INV-G", [{ description: "Acme Foreign", tenantId: otherTenantId }]);
    await make("INV-K", [{ description: "Acme Snack 3.5 oz S'mores ZPC-001" }]);
    // An older line of a flavor holds the flavor's own name; the page shows "Acme Vape - Plum".
    const flavor = async (number: string, name: string, parentName: string, parentOf: string) => {
      const base = { unit: "each", pricePerUnit: 10 };
      const parent = await prisma.product.create({
        data: { ...base, tenantId: parentOf, name: parentName },
      });
      const product = await prisma.product.create({
        data: { ...base, tenantId, name, variantName: name, parentProductId: parent.id },
      });
      await make(number, [{ description: name, productId: product.id }]);
    };
    await flavor("INV-H", "Plum", "Acme Vape", tenantId);
    await flavor("INV-J", "Fig", "Acme Jar", otherTenantId);
  });

  const find = async (query: Record<string, unknown>) => {
    const user = { sub: "u", role: "OPERATOR", tenantId: mine.tenantId };
    const res = (await h.run(mine.tenantId, () =>
      h.ctx.invoicesService.findAll(query as never, user as never),
    )) as { data: { invoiceNumber: string }[]; meta: { total: number } };
    expect(res.meta.total).toBe(res.data.length);
    return res.data.map((r) => r.invoiceNumber).sort();
  };

  it.each([
    ["every word on one line, any order and case", "mint POD", ["INV-A", "INV-E", "INV-F"]],
    ["words on two different lines", "pod grape", []],
    ["a number stays an invoice number", "1042", ["INV-1042"]],
    ["a word from the product's name, one from the line", "widget CAN", ["INV-D"]],
    ["a line of another business", "foreign", []],
    ["an older flavor line, by its product's name", "plum vape", ["INV-H"]],
    ["a flavor as the page writes its name", "acme vape - plum", ["INV-H"]],
    ["marks around words", "(pod), mint,", ["INV-A", "INV-E", "INV-F"]],
    ["marks inside words", "3.5 s'mores, zpc-001", ["INV-K"]],
    ["a mark left out inside a word", "zpc001", []],
    ["an invoice number with its mark", "inv-1042", ["INV-1042"]],
    ["the product's name in another business", "fig jar", []],
  ])("%s", async (_name, search, expected) => {
    expect(await find({ search, searchProducts: true })).toEqual(expected);
  });

  it("without the flag the same words find nothing, as today", async () => {
    expect(await find({ search: "mint pod" })).toEqual([]);
  });

  it("a customer and a status still hold", async () => {
    const query = { search: "mint pod", searchProducts: true, status: "SENT" };
    expect(await find({ ...query, customerId: mine.customerId })).toEqual(["INV-A"]);
  });
});
