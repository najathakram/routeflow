/**
 * W-2900: a save of a refused order (a note is enough) bills nothing again. W-3591: shipping that moved to another invoice
 * is not charged twice when the first one is un-voided. Stateful fake, the real service; Postgres rows: stop-outcome-refused.db
 * and order-discount-share.db.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { InvoicesService } from "./invoices.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { SplitInvoiceFakeDb, fakeOrderLine } from "./testing/split-invoice-fake-db";
import { buildSplitInvoicesService } from "./testing/split-invoice-service";

describe("a refused or part-billed order's invoices", () => {
  let service: InvoicesService;
  let db: SplitInvoiceFakeDb;

  beforeEach(async () => {
    const prisma = createMockPrisma();
    db = new SplitInvoiceFakeDb();
    db.install(prisma);
    const p = prisma as any;
    p.$executeRaw = jest.fn().mockResolvedValue(0);
    p.tenantTransaction = jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ ...p.forTenant(), $executeRaw: p.$executeRaw, $queryRaw: jest.fn() }),
    );
    service = await buildSplitInvoicesService(InvoicesService, prisma, {
      writeSaleEntries: jest.fn(),
      reverseInvoiceEntries: jest.fn(),
      settleRegulatedLedger: jest.fn().mockResolvedValue({ written: 0, amendedPeriod: null }),
    });
  });

  const line = (id: string, qty: number, unitPrice: number, invoicedQty = 0) =>
    fakeOrderLine({
      ...{ id, productId: `p-${id}`, qty, unitPrice, invoicedQty, subtotal: qty * unitPrice },
      ...{ boxes: null, pieces: null, unitsPerBox: null },
    });
  const order = (over: object, lines: object[]) =>
    db.addOrder(
      {
        ...{ id: "ord-1", customerId: "cust-1", orderNumber: "ORD-1", tax: 0, shippingFee: 0 },
        ...over,
      },
      lines,
    );
  const invoice = (id: string, status: string, day: number, money: object) =>
    db.invoices.push({
      ...{ id, status, orderId: "ord-1", customerId: "cust-1", tenantId: "test-tenant" },
      ...{ invoiceNumber: id, deliveryBatchId: null, depositPercent: null, dueDate: null },
      ...{ discount: 0, shippingFee: 0, taxAmount: 0, subtotal: 0, total: 0, ...money },
      createdAt: new Date(Date.UTC(2026, 0, day)),
    });
  const totalOf = (id: string) => Number(db.invoices.find((i) => i.id === id)!.total);

  it.each([
    ["REFUSED", 0],
    ["CONFIRMED", 130],
  ])("a save of an order that is %s leaves its empty draft at %s", async (status, bill) => {
    order({ status, subtotal: 130, total: 130 }, [line("a", 10, 10), line("b", 1, 30)]);
    invoice("inv-1", "DRAFT", 1, {});
    await service.reconcileOrderDraftInvoice("ord-1", { basis: "order" });
    expect(totalOf("inv-1")).toBe(bill);
  });

  it("shipping of 7.00: voided, the rest billed, then un-voided: charged once", async () => {
    order({ status: "CONFIRMED", subtotal: 100, shippingFee: 7, total: 107 }, [
      line("a", 10, 10, 4),
    ]);
    invoice("inv-1", "VOID", 1, { subtotal: 60, shippingFee: 7, total: 67 });
    invoice("inv-2", "DRAFT", 2, { subtotal: 40, shippingFee: 7, total: 47 });
    const row = { orderItemId: "a", productId: "p-a", unitPrice: 10 };
    db.invoiceItems.push({ ...row, id: "ii-1", invoiceId: "inv-1", qty: 6, subtotal: 60 });
    db.invoiceItems.push({ ...row, id: "ii-2", invoiceId: "inv-2", qty: 4, subtotal: 40 });
    await service.unvoidInvoice("inv-1");
    const shipping = db.invoices.map((i) => Number(i.shippingFee));
    expect(shipping).toEqual([0, 7]);
    expect(totalOf("inv-1") + totalOf("inv-2")).toBe(107);
  });
});
