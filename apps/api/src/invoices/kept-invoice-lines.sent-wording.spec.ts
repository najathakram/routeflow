/**
 * W-3286: an issued invoice keeps the text and suggested price it was sent with when its order is saved. A rebuild from
 * the order keeps them on a line that is still the same order line and product; a draft, a new line, a swapped product
 * and a custom line take the order's text. Dummy, acme-style data only.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { InvoicesService } from "./invoices.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { SplitInvoiceFakeDb, fakeOrderLine } from "./testing/split-invoice-fake-db";
import { buildSplitInvoicesService } from "./testing/split-invoice-service";
import { rebuildKeptItems } from "./kept-invoice-lines";
import { invoiceFingerprint } from "./invoice-send-state";

const OLD = "Acme Cola 2024";
const product = (name: string) => ({
  name,
  unitsPerBox: null,
  trackedCategoryId: null,
  trackedSubcategoryId: null,
  category: null,
});
const orderLine = (id: string, productId: string | null, name: string | null, qty = 10) =>
  fakeOrderLine({
    id,
    productId,
    name: productId ? null : name,
    product: productId ? product(name!) : null,
    qty,
    boxes: null,
    pieces: null,
    unitsPerBox: null,
    unitPrice: 5,
    subtotal: qty * 5,
    invoicedQty: qty,
  });

let db: SplitInvoiceFakeDb;
let service: any;

async function seed(
  status: string,
  opts: { orderStatus?: string; text?: string; custom?: boolean } = {},
) {
  const { orderStatus = "DELIVERED", text = OLD, custom = false } = opts;
  const prisma: any = createMockPrisma();
  db = new SplitInvoiceFakeDb();
  db.install(prisma);
  // The fake returns the invoice status only when the include asks for it, as Prisma does.
  const find = prisma.invoiceItem.findMany.getMockImplementation();
  prisma.invoiceItem.findMany.mockImplementation(async (args: any) => {
    const rows = await find(args);
    if (args?.include?.invoice)
      for (const r of rows)
        r.invoice = { status: db.invoices.find((i: any) => i.id === r.invoiceId)!.status };
    return rows;
  });
  service = await buildSplitInvoicesService(InvoicesService, prisma);
  db.addOrder(
    {
      id: "ord-1",
      customerId: "c-1",
      orderNumber: "ORD-1",
      subtotal: 100,
      tax: 0,
      shippingFee: 0,
      total: 100,
      status: orderStatus,
    },
    [
      orderLine("a", "p-1", "Acme Cola"),
      custom ? orderLine("b", null, "New words") : orderLine("b", "p-2", "Acme Tea"),
    ],
  );
  db.invoices.push({
    id: "inv-1",
    orderId: "ord-1",
    customerId: "c-1",
    tenantId: "test-tenant",
    invoiceNumber: "INV-1",
    status,
    deliveryBatchId: null,
    depositPercent: orderStatus === "CONFIRMED" && status !== "DRAFT" ? 50 : null,
    discount: 0,
    shippingFee: 0,
    dueDate: null,
    issueDate: new Date("2026-01-01"),
    subtotal: 100,
    taxAmount: 0,
    total: 100,
    payments: status === "PAID" ? [{ amount: 100, status: "PAID", method: "CASH" }] : [],
    lineGrouping: null,
    createdAt: new Date("2026-01-01"),
  });
  const row = (id: string, oi: string, productId: string | null, description: string) => ({
    id,
    invoiceId: "inv-1",
    orderItemId: oi,
    productId,
    description,
    qty: 10,
    boxes: null,
    pieces: null,
    unitsPerBox: null,
    unitLabel: null,
    unitPrice: 5,
    subtotal: 50,
    categoryTaxAmount: 0,
    trackedCategoryId: null,
    trackedSubcategoryId: null,
    notes: null,
    productCategoryLabel: null,
    msrp: null,
    discount: 0,
    originalPrice: null,
    priceType: "STANDARD",
    promoFreeUnits: null,
    taxRate: 0,
  });
  db.invoiceItems.push(
    row("ii-a", "a", "p-1", text),
    row("ii-b", "b", custom ? null : "p-2", custom ? "Old words" : "Acme Tea"),
  );
}

const words = () =>
  Object.fromEntries(db.invoiceItems.map((i: any) => [i.orderItemId, i.description]));
const subtotals = () => db.invoiceItems.map((i: any) => Number(i.subtotal)).sort();
const fingerprint = () => invoiceFingerprint({ ...db.invoices[0], items: db.invoiceItems } as any);
const resync = () => service.resyncOrderInvoicesForEdit("ord-1", undefined, undefined, "u-1");
const reconcile = () =>
  service.reconcileOrderDraftInvoice("ord-1", { basis: "order", actor: "u-1" });

/** One stored row, rebuilt through `rebuildKeptItems` itself (the suggested price needs no service). */
async function rebuildOne(status: string, over: Record<string, unknown> = {}) {
  const stored: any = {
    id: "r-1",
    orderItemId: "a",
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
    description: OLD,
    msrp: 9.99,
  };
  const update = jest.fn();
  const none = { count: jest.fn().mockResolvedValue(0), updateMany: jest.fn() };
  const { id: _id, ...built } = stored;
  const create = await rebuildKeptItems(
    {
      invoiceItem: {
        findMany: async () => [{ ...stored, invoice: { status } }],
        deleteMany: jest.fn(),
        update,
      },
      creditNoteItem: none,
      returnItem: none,
    } as any,
    "inv-1",
    [],
    [{ ...built, description: "Acme Cola", msrp: 12.99, ...over }],
  );
  // what the line reads after the rebuild: the in-place write or the new row, else the stored one
  return { ...stored, ...(update.mock.calls[0]?.[0].data ?? create[0] ?? {}) };
}

describe("W-3286: an issued invoice keeps its wording when its order is saved", () => {
  it.each(["SENT", "PARTIAL", "PAID"])("T1: %s, delivered order, plain resync", async (status) => {
    await seed(status);
    await resync();
    expect(words()).toEqual({ a: OLD, b: "Acme Tea" });
  });

  it("T2: paid, a line cut to 5 (row written again)", async () => {
    await seed("PAID");
    Object.assign(db.line("a"), { qty: 5, subtotal: 25 });
    await resync();
    expect(words().a).toBe(OLD);
    expect(subtotals()).toEqual([25, 50]);
  });

  it("T3: paid, text typed before sending", async () => {
    await seed("PAID", { text: "Cola, as agreed with Sam" });
    await resync();
    expect(words().a).toBe("Cola, as agreed with Sam");
  });

  it("T4: sent deposit invoice, order edited before delivery", async () => {
    await seed("SENT", { orderStatus: "CONFIRMED" });
    await reconcile();
    expect(words().a).toBe(OLD);
  });

  it("T5: a resync that follows only a rename leaves the fingerprint; G6: same rows", async () => {
    await seed("SENT");
    const before = fingerprint();
    await resync();
    expect(fingerprint()).toBe(before);
    // G6: the same rows are kept, so their regulated ledger rows stay as they are
    expect(db.invoiceItems.map((i: any) => i.id).sort()).toEqual(["ii-a", "ii-b"]);
  });

  it("T6: sent, the suggested price stays", async () => {
    expect((await rebuildOne("SENT")).msrp).toBe(9.99);
  });

  it("T7: paid, a custom line renamed on the order in the same save", async () => {
    await seed("PAID", { custom: true });
    await resync();
    expect(words()).toEqual({ a: OLD, b: "New words" });
  });

  it("G1: a draft takes the new name before delivery", async () => {
    await seed("DRAFT", { orderStatus: "CONFIRMED" });
    await reconcile();
    expect(words().a).toBe("Acme Cola");
  });

  it("G1: a draft takes the new name after delivery", async () => {
    await seed("DRAFT");
    await resync();
    expect(words().a).toBe("Acme Cola");
  });

  it("G1: a draft takes the new suggested price", async () => {
    expect((await rebuildOne("DRAFT")).msrp).toBe(12.99);
  });

  it("G2: a swapped product takes the new product's name", async () => {
    await seed("PAID");
    Object.assign(db.line("a"), { productId: "p-9", product: product("Acme Water") });
    await resync();
    expect(words().a).toBe("Acme Water");
  });

  it("G3: a new line takes the order's text", async () => {
    await seed("PAID");
    db.orderItems.push({
      ...orderLine("c", "p-3", "Acme Juice"),
      orderId: "ord-1",
      invoicedQty: 0,
    });
    await resync();
    expect(words().c).toBe("Acme Juice");
  });

  it("G4: a changed order note reaches the sent invoice", async () => {
    await seed("SENT");
    db.line("a").notes = "Back door";
    await resync();
    expect(db.invoiceItems.find((i: any) => i.orderItemId === "a")!.notes).toBe("Back door");
  });

  it("G5: a changed selling unit takes the new suggested price", async () => {
    expect((await rebuildOne("SENT", { unitLabel: "Case" })).msrp).toBe(12.99);
  });

  it("T1b: a changed selling unit still keeps the text", async () => {
    expect((await rebuildOne("SENT", { unitLabel: "Case" })).description).toBe(OLD);
  });

  it.each([
    ["first", ["Acme Cola 2024", "2 free, with thanks"]],
    ["second", ["2 free, with thanks", "Acme Cola 2024"]],
  ])("two stored rows on one line and product (%s order): the order's text", async (_n, texts) => {
    const update = jest.fn();
    const none = { count: jest.fn().mockResolvedValue(0), updateMany: jest.fn() };
    const rows = texts.map((description, k) => ({
      id: `r-${k}`,
      orderItemId: "a",
      productId: "p-1",
      description,
      msrp: 9.99,
      unitLabel: null,
      invoice: { status: "SENT" },
    }));
    const create = await rebuildKeptItems(
      {
        invoiceItem: { findMany: async () => rows, deleteMany: jest.fn(), update },
        creditNoteItem: none,
        returnItem: none,
      } as any,
      "inv-1",
      [],
      [{ orderItemId: "a", productId: "p-1", description: "Acme Cola", msrp: 12.99 }],
    );
    expect(create.map((c) => [c.description, c.msrp])).toEqual([["Acme Cola", 12.99]]);
  });
});
