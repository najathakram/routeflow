import { InvoicesService } from "./invoices.service";
import { buildManualInvoiceLines } from "./manual-invoice-lines";
import { buildEditedLines, inPlacePatch, matchEditLines } from "./invoice-edit-plan";

/**
 * W-1485 / SA-1308 PR-1 (R4, R5): the category label is stamped ONCE when a line is created and then never follows the
 * product. These specs drive the three line builders (order -> invoice, manual / estimate convert / recurring, and the
 * DRAFT/issued edit) with a product that is recategorised after the sale.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const service = new (InvoicesService as any)(...Array(15).fill(undefined));
const fromOrder = (li: any) => (service as any).buildInvoiceItemData(li, Number(li.qty), "acme-t");

const orderLine = (over: Record<string, unknown> = {}) => ({
  id: "oi-1",
  productId: "p-cola",
  qty: 2,
  boxes: null,
  pieces: null,
  unitsPerBox: null,
  unitPrice: 5,
  subtotal: 10,
  trackedCategoryId: null,
  product: { name: "Cola", unitsPerBox: 0, category: "Beverages" },
  trackedCategory: null,
  ...over,
});

describe("T3: order -> invoice line (buildInvoiceItemData, C1)", () => {
  it("stamps the product category on the new line", () => {
    expect(fromOrder(orderLine()).productCategoryLabel).toBe("Beverages");
  });

  it("is a snapshot: recategorising the product afterwards does not move the stored line", () => {
    const li = orderLine();
    const line = fromOrder(li);
    li.product.category = "Drinks"; // the product is edited after the sale
    expect(line.productCategoryLabel).toBe("Beverages");
  });

  it("T8: a SEPARATE_SECTION line is headed by its tracked category, once", () => {
    const line = fromOrder(
      orderLine({
        trackedCategoryId: "cat-tob",
        trackedCategory: { name: "Tobacco", invoiceTreatment: "SEPARATE_SECTION" },
      }),
    );
    expect(line.productCategoryLabel).toBe("Tobacco");
  });

  it("an uncategorised product has no label", () => {
    expect(
      fromOrder(orderLine({ product: { name: "Cola", unitsPerBox: 0, category: "  " } }))
        .productCategoryLabel,
    ).toBeNull();
  });
});

describe("T3: manual invoice / estimate convert / recurring (buildManualInvoiceLines, C5)", () => {
  const productMap = new Map<string, any>([
    [
      "p-cola",
      { id: "p-cola", unitsPerBox: null, category: " Beverages ", trackedCategoryId: null },
    ],
    [
      "p-leaf",
      { id: "p-leaf", unitsPerBox: null, category: "Snacks", trackedCategoryId: "cat-tob" },
    ],
  ]);
  const categoryMap = new Map<string, any>([
    [
      "cat-tob",
      {
        name: "Tobacco",
        invoiceTreatment: "SEPARATE_SECTION",
        taxType: "PERCENT_OF_SALE",
        rate: 0.1,
        priceIncludesTax: false,
      },
    ],
  ]);
  const build = (productId: string) =>
    buildManualInvoiceLines([{ description: "x", productId, qty: 1, unitPrice: 4 }] as never, {
      productMap,
      categoryMap,
      tenantId: "acme-t",
      clampFreeUnits: () => 0,
    }).itemsData[0] as any;

  it("stamps the trimmed product category", () => {
    expect(build("p-cola").productCategoryLabel).toBe("Beverages");
  });

  it("T8: a SEPARATE_SECTION product is headed by its tracked category name", () => {
    expect(build("p-leaf").productCategoryLabel).toBe("Tobacco");
  });

  it("a line with no product has no label", () => {
    const line = buildManualInvoiceLines([{ description: "Fee", qty: 1, unitPrice: 4 }] as never, {
      productMap,
      categoryMap,
      tenantId: "acme-t",
      clampFreeUnits: () => 0,
    }).itemsData[0] as any;
    expect(line.productCategoryLabel).toBeNull();
  });
});

describe("T5: the invoice edit (buildEditedLines + inPlacePatch)", () => {
  const stored = (id: string, productId: string, label: string | null) =>
    ({
      id,
      productId,
      description: id,
      qty: 2,
      unitPrice: 5,
      discount: 0,
      taxRate: 0,
      subtotal: 10,
      boxes: null,
      pieces: null,
      unitsPerBox: null,
      categoryTaxAmount: 0,
      trackedCategoryId: null,
      productCategoryLabel: label,
    }) as any;
  // both products have since moved to "Drinks"; a NEW sale of either takes the live "Drinks"
  const productMap = new Map<string, any>([
    ["p-cola", { id: "p-cola", name: "Cola", category: "Drinks", trackedCategoryId: null }],
    ["p-chips", { id: "p-chips", name: "Chips", category: "Snacks", trackedCategoryId: null }],
  ]);
  const edit = (items: any[], rows: any[]) =>
    buildEditedLines({
      items,
      stored: rows,
      matches: matchEditLines(items as any, rows),
      productMap,
      categoryMap: new Map(),
      clampFreeUnits: (free: number | undefined) => free ?? 0,
      warn: jest.fn(),
    } as any);

  it("a kept row keeps its stored label (untouched, or changed but the same product); a new row takes the live category", () => {
    const rows = [stored("row-1", "p-cola", "Beverages"), stored("row-2", "p-cola", "Beverages")];
    const lines = edit(
      [
        {
          id: "row-1",
          productId: "p-cola",
          description: "row-1",
          qty: 2,
          unitPrice: 5,
          discount: 0,
        },
        {
          id: "row-2",
          productId: "p-cola",
          description: "row-2",
          qty: 3,
          unitPrice: 5,
          discount: 0,
        }, // qty changed
        { productId: "p-chips", description: "Chips", qty: 1, unitPrice: 4, discount: 0 }, // a new line
      ],
      rows,
    );
    // untouched: the row spread carries the stored label; nothing is patched in place
    expect(lines[0].untouched).toBe(true);
    expect(lines[0].data.productCategoryLabel).toBe("Beverages");
    expect(inPlacePatch(lines[0], rows[0])).toBeNull();
    // changed, same product: the write never names the column, so the stored "Beverages" stays (not "Drinks")
    expect(lines[1].untouched).toBe(false);
    expect(inPlacePatch(lines[1], rows[1])).not.toHaveProperty("productCategoryLabel");
    // a truly new line takes the live category
    expect(lines[2].rowId).toBeNull();
    expect(lines[2].data.productCategoryLabel).toBe("Snacks");
  });

  it("a row whose product is substituted is a new sale: it takes the live category", () => {
    const rows = [stored("row-1", "p-cola", "Beverages")];
    const [line] = edit(
      [
        {
          id: "row-1",
          productId: "p-chips",
          description: "Chips",
          qty: 2,
          unitPrice: 5,
          discount: 0,
        },
      ],
      rows,
    );
    expect(inPlacePatch(line, rows[0])).toMatchObject({ productCategoryLabel: "Snacks" });
  });
});
