/**
 * W-1485 / SA-1308 PR-1 (R5, R3): the two restatement rebuilds re-create an invoice's lines from the order, and every line
 * that already existed keeps the heading it was created under, whatever the product's category is now. A line that did not
 * exist takes the live category. Neither rebuild ever writes the invoice's `lineGrouping` (T11: frozen at create).
 * Over the stateful fake in ./testing/split-invoice-fake-db.ts, like invoices.restatement-audit-p3.spec.ts.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { InvoicesService } from "./invoices.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { SplitInvoiceFakeDb, fakeOrderLine } from "./testing/split-invoice-fake-db";
import { buildSplitInvoicesService } from "./testing/split-invoice-service";
import { carryProductCategoryLabels } from "./invoice-line-grouping";
import { rebuildKeptItems } from "./kept-invoice-lines";

describe("a restatement rebuild keeps each line's stored category heading", () => {
  let service: InvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let db: SplitInvoiceFakeDb;
  const mockLedger = {
    writeSaleEntries: jest.fn(),
    reverseInvoiceEntries: jest.fn(),
    settleRegulatedLedger: jest.fn().mockResolvedValue({ written: 0, amendedPeriod: null }),
  };

  beforeEach(async () => {
    prisma = createMockPrisma();
    db = new SplitInvoiceFakeDb();
    db.install(prisma);
    service = await buildSplitInvoicesService(InvoicesService, prisma, mockLedger);
  });

  const productOf = (name: string, category: string) => ({
    name,
    unitsPerBox: 12,
    trackedCategoryId: null,
    trackedSubcategoryId: null,
    category,
  });

  /** The product was sold as "Beverages", then recategorised "Drinks"; the order line reads the product live. */
  const seed = (
    status: string,
    orderStatus: string,
    extraLines: any[] = [],
    firstLine: Record<string, unknown> = {},
  ) => {
    db.addOrder(
      {
        id: "ord-1",
        customerId: "cust-1",
        orderNumber: "ORD-1",
        subtotal: 282,
        tax: 23.27,
        shippingFee: 0,
        total: 305.27,
        status: orderStatus,
      },
      [fakeOrderLine({ product: productOf("Widget", "Drinks"), ...firstLine }), ...extraLines],
    );
    db.invoices.push({
      id: "inv-1",
      orderId: "ord-1",
      customerId: "cust-1",
      tenantId: "test-tenant",
      invoiceNumber: "INV-1",
      status,
      deliveryBatchId: null,
      depositPercent: status === "SENT" ? 50 : null,
      discount: 0,
      shippingFee: 0,
      dueDate: null,
      issueDate: new Date("2026-03-01T00:00:00Z"),
      subtotal: 282,
      taxAmount: 23.27,
      total: 305.27,
      payments: [{ amount: 305.27, status: "PAID", method: "CASH" }],
      lineGrouping: "category", // frozen at create
      createdAt: new Date(Date.UTC(2026, 0, 1)),
    });
    db.invoiceItems.push({
      id: "ii-1",
      invoiceId: "inv-1",
      orderItemId: "oi-1",
      productId: "p-1",
      qty: 120,
      unitsPerBox: 12,
      subtotal: 282,
      productCategoryLabel: "Beverages",
    });
  };
  const cutLineInHalf = () => {
    Object.assign(db.line("oi-1"), { qty: 60, boxes: 5, subtotal: 141 });
    Object.assign(db.orders.get("ord-1")!, { subtotal: 141, tax: 11.63, total: 152.63 });
  };
  const labels = () =>
    db.invoiceItems
      .filter((i) => i.invoiceId === "inv-1")
      .map((i) => [i.orderItemId, i.productCategoryLabel]);

  it("T4: the post-delivery restatement of a sent grouped invoice (rebuildSiblingDrafts, preserveStatus) keeps Beverages", async () => {
    seed("PAID", "DELIVERED");
    cutLineInHalf();
    const rows = await service.resyncOrderInvoicesForEdit(
      "ord-1",
      0,
      undefined,
      undefined,
      "user-9",
    );
    expect(labels()).toEqual([["oi-1", "Beverages"]]); // restamped "Drinks" without the carry
    // W-1763: the restated non-DRAFT row carries the non-persisted "before" tag the edit response reads
    expect(rows![0].restatedFrom).toEqual({ status: "PAID", total: 305.27 });
  });

  it("T4: the issued deposit mirror's restatement (reconcileOrderDraftInvoice) keeps Beverages", async () => {
    seed("SENT", "CONFIRMED");
    cutLineInHalf();
    await service.reconcileOrderDraftInvoice("ord-1", { basis: "order", actor: "user-1" });
    expect(labels()).toEqual([["oi-1", "Beverages"]]);
  });

  it("T11: neither rebuild writes lineGrouping", async () => {
    seed("SENT", "CONFIRMED");
    cutLineInHalf();
    await service.reconcileOrderDraftInvoice("ord-1", { basis: "order", actor: "user-1" });
    expect(db.invoiceUpdateCalls).toHaveLength(1);
    expect(db.invoiceUpdateCalls[0].data).not.toHaveProperty("lineGrouping");
    expect(db.invoices[0].lineGrouping).toBe("category");

    db.invoices.length = 0;
    db.invoiceItems.length = 0;
    db.invoiceUpdateCalls.length = 0;
    seed("PAID", "DELIVERED");
    cutLineInHalf();
    await service.resyncOrderInvoicesForEdit("ord-1", 0, undefined, undefined, "user-9");
    expect(db.invoiceUpdateCalls[0].data).not.toHaveProperty("lineGrouping");
    expect(db.invoices[0].lineGrouping).toBe("category");
  });

  it("T5 (rebuild): a line the invoice never had takes the live category, the kept line keeps its own", async () => {
    seed("SENT", "CONFIRMED", [
      fakeOrderLine({ id: "oi-2", productId: "p-2", product: productOf("Chips", "Snacks") }),
    ]);
    cutLineInHalf();
    await service.reconcileOrderDraftInvoice("ord-1", { basis: "order", actor: "user-1" });
    expect(labels()).toEqual([
      ["oi-1", "Beverages"],
      ["oi-2", "Snacks"],
    ]);
  });

  describe("SA-1350 (b): a renamed regulated category does not rename the stored heading", () => {
    const tobaccoLine = {
      trackedCategoryId: "cat-tob",
      // the category was renamed after the sale; the order line's own snapshot reads the new name
      trackedCategory: { name: "Tobacco and Vape", invoiceTreatment: "SEPARATE_SECTION" },
    };
    const storeTobacco = () => {
      db.invoiceItems[0].productCategoryLabel = "Tobacco";
    };

    it("the issued deposit mirror's restatement (reconcileOrderDraftInvoice) keeps Tobacco", async () => {
      seed("SENT", "CONFIRMED", [], tobaccoLine);
      storeTobacco();
      cutLineInHalf();
      await service.reconcileOrderDraftInvoice("ord-1", { basis: "order", actor: "user-1" });
      expect(labels()).toEqual([["oi-1", "Tobacco"]]);
    });

    it("the post-delivery restatement (resyncOrderInvoicesForEdit) keeps Tobacco", async () => {
      seed("PAID", "DELIVERED", [], tobaccoLine);
      storeTobacco();
      cutLineInHalf();
      await service.resyncOrderInvoicesForEdit("ord-1", 0, undefined, undefined, "user-9");
      expect(labels()).toEqual([["oi-1", "Tobacco"]]);
    });
  });
});

describe("carryProductCategoryLabels", () => {
  it("carries a stored label (including a stored null) by orderItemId and leaves an unmatched line as built", () => {
    const out = carryProductCategoryLabels(
      [
        { orderItemId: "a", productCategoryLabel: "Drinks" },
        { orderItemId: "b", productCategoryLabel: "Snacks" },
        { orderItemId: "c", productCategoryLabel: "Fresh" },
        { orderItemId: null, productCategoryLabel: "Misc" },
      ],
      [
        { orderItemId: "a", productCategoryLabel: "Beverages" },
        { orderItemId: "b", productCategoryLabel: null }, // a legacy line stays unlabelled
        { orderItemId: null, productCategoryLabel: "Other" },
      ],
    );
    expect(out.map((l) => l.productCategoryLabel)).toEqual(["Beverages", null, "Fresh", "Misc"]);
  });

  it("a stored row for a DIFFERENT product is not a match: a substituted line takes the fresh stamp", () => {
    const out = carryProductCategoryLabels(
      [
        { orderItemId: "a", productId: "p-chips", productCategoryLabel: "Snacks" },
        { orderItemId: "b", productId: "p-cola", productCategoryLabel: "Drinks" },
      ],
      [
        { orderItemId: "a", productId: "p-cola", productCategoryLabel: "Beverages" },
        { orderItemId: "b", productId: "p-cola", productCategoryLabel: "Beverages" },
      ],
    );
    expect(out.map((l) => l.productCategoryLabel)).toEqual(["Snacks", "Beverages"]);
  });

  it("a stored row that did not select the column is not a match", () => {
    const out = carryProductCategoryLabels(
      [{ orderItemId: "a", productCategoryLabel: "Drinks" }],
      [{ orderItemId: "a" }],
    );
    expect(out[0].productCategoryLabel).toBe("Drinks");
  });
});

describe("rebuildKeptItems (the sibling-draft rebuild's item step)", () => {
  const row = (over: Record<string, unknown> = {}) => ({
    id: "row-1",
    orderItemId: "oi-1",
    productId: "p-1",
    trackedCategoryId: null,
    trackedSubcategoryId: null,
    qty: 12,
    boxes: null,
    pieces: null,
    unitsPerBox: null,
    unitLabel: null,
    subtotal: 96,
    categoryTaxAmount: 0,
    description: "Widget",
    productCategoryLabel: "Beverages",
    ...over,
  });
  const fakeDb = (rows: any[]) => ({
    invoiceItem: {
      findMany: jest.fn().mockResolvedValue(rows),
      deleteMany: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
    },
    // B1594: a re-created line hands its credits and returns to its successor
    creditNoteItem: {
      count: jest.fn().mockResolvedValue(0),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    returnItem: {
      count: jest.fn().mockResolvedValue(0),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
  });
  // what the builder makes today: the product has since moved to "Drinks"
  const rebuilt = (over: Record<string, unknown> = {}) => {
    const { id: _i, ...r } = row({ productCategoryLabel: "Drinks" });
    return { ...r, ...over };
  };

  it("a kept line is neither rewritten nor restamped when only the product's category moved", async () => {
    const d = fakeDb([row()]);
    const create = await rebuildKeptItems(d, "inv-1", [], [rebuilt()]);
    expect(create).toEqual([]);
    expect(d.invoiceItem.update).not.toHaveBeenCalled();
  });

  it("a re-created line (its qty changed) keeps the stored heading", async () => {
    const d = fakeDb([row()]);
    const create = await rebuildKeptItems(d, "inv-1", [], [rebuilt({ qty: 6, subtotal: 48 })]);
    expect(create).toHaveLength(1);
    expect(create[0].productCategoryLabel).toBe("Beverages");
  });
});
