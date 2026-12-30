import { summarizeByProduct, type CountableLine, type FamilyProduct } from "@routeflow/pricing";
import { describeDb } from "../common/testing/db-spec";
import { soldByInvoice } from "./invoice-list-sold";
import { issuedEditDbHarness } from "./testing/issued-edit-db-harness";

jest.mock("./invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

/** W-3656, real Postgres: the list counts what the invoice's own page counts. Throwaway `qa-w3656-*` tenants. */
describeDb("W-3656: what was sold, list and page - real Postgres", () => {
  const h = issuedEditDbHarness("w3656", "invoice-list-sold.db.spec.ts");

  it("mixed units, a confirmed line, old lines and a charge: the list says what the page says", async () => {
    const { prisma, invoicesService } = h.ctx;
    const { tenantId, inv, actor } = await h.seed("mine", { lines: [] });
    const foreign = await h.newTenant("other");
    const base = { unit: "each", pricePerUnit: 10, unitsPerBox: 10 };
    const make = (name: string, more: object = {}) =>
      prisma.product.create({ data: { ...base, tenantId, name, ...more } });
    const family = await make("Acme Shot");
    const theirs = await make("Acme Foreign", { tenantId: foreign });
    const flavor = (name: string, parentProductId: string) =>
      make(name, { variantName: name, parentProductId });
    const pods = ["Mint", "Grape"].map((f) => `Acme Pod 30K 5-CT - ${f}`);
    const boxed = { qty: 26, boxes: 2, pieces: 6, unitsPerBox: 10 };
    const lines = [
      { productId: (await make(pods[0])).id, ...boxed },
      { productId: (await make(pods[1])).id, qty: 5, boxes: 0, pieces: 5, unitsPerBox: 10 },
      { productId: (await flavor("Lime", family.id)).id, ...boxed },
      { productId: (await flavor("Plum", family.id)).id, ...boxed },
      { productId: (await flavor("Fig", theirs.id)).id, ...boxed, description: "Fig" },
      { productId: (await make("Acme Bolt")).id, qty: 3, description: "Acme Bolt, old name" }, // no split, no pack size
      {
        productId: (await make("Acme Can", { unitsPerBox: null, unit: "can" })).id,
        qty: 4,
        description: "Acme Can",
      },
      { qty: 1 },
    ];
    await prisma.invoiceItem.createMany({
      data: lines.map((l, position) => ({
        ...{ tenantId, invoiceId: inv.id, position, unitPrice: 10, subtotal: 10 },
        description: `line ${position}`,
        ...l,
      })),
    });
    const productLines = [{ name: "Acme Pod 30K 5-CT", products: pods }];
    const config = invoicesService["systemConfig"] as unknown as { getAll: jest.Mock };
    config.getAll.mockResolvedValue({ "invoice.productLines": JSON.stringify(productLines) });

    const ask = (as: string) =>
      h.run(as, () => soldByInvoice(prisma, invoicesService["systemConfig"], [inv.id]));
    const [{ sold }] = await ask(tenantId);
    const page = await h.run(tenantId, () => invoicesService.findOne(inv.id, actor("OPERATOR")));
    // as ProductTotals counts them on the web, from the JSON it gets
    type PageLine = CountableLine & { product: FamilyProduct | null };
    const items = JSON.parse(JSON.stringify(page.items)) as PageLine[];
    const rows = summarizeByProduct(items, (l) => l.product, productLines);
    expect(sold).toEqual([
      { name: "Acme Pod 30K 5-CT", headline: "31 pcs" },
      { name: "Acme Shot", headline: "52 pcs" },
      { name: "Fig", headline: "26 pcs" },
      { name: "Acme Bolt, old name", headline: "1 line" },
      { name: "Acme Can", headline: "4 cans" },
      { name: "Other lines", headline: "1 line" },
    ]);
    expect(sold.map((r) => r.headline)).toEqual(rows.map((r) => r.headline));
    expect(JSON.stringify(sold)).not.toContain("Foreign");

    expect(await ask(foreign)).toEqual([]); // the id of another business: nothing
  });
});
