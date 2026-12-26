/**
 * W-3087: one queue row makes one bill: posted twice, a double tap, two people at once, or posted
 * again after the receive failed, with and without an invoice number.
 */
import { ConflictException } from "@nestjs/common";
import { createMockPrisma } from "../testing/prisma-mock";
import { BatchImportService } from "./batch-import.service";

/** The row and the bills it makes. `create` replays a key and refuses a taken number, as the real one does. */
function world(invoiceNumber: string | null) {
  const prisma = createMockPrisma();
  const row: Record<string, any> = {
    id: "i1",
    batchId: "b1",
    status: "CLEAN",
    supplierMatchId: "s1",
    invoiceNumber,
    total: "10.00",
    vendorBillId: null,
    extractedPayload: {
      items: [{ matchedProductId: "p1", confidence: "high", qty: 1, unitCost: 10 }],
    },
  };
  prisma.importBatch.findFirst.mockResolvedValue({ id: "b1" });
  prisma.importQueueItem.findMany.mockImplementation(async () =>
    row.status === "CLEAN" ? [{ ...row }] : [],
  );
  prisma.importQueueItem.update.mockImplementation(async ({ data }: any) => ({
    ...Object.assign(row, data),
  }));
  const bills: Array<{ id: string; status: string; key?: string; number?: string }> = [];
  const stock: string[] = [];
  prisma.vendorBill.findFirst.mockImplementation(
    async ({ where }: any) => bills.find((b) => b.id === where.id && b.status !== "VOID") ?? null,
  );
  const vendorBills = {
    create: jest.fn(async (dto: any, _by?: string, key?: string) => {
      const twin = key && bills.find((b) => b.key === key);
      if (twin) return { ...twin, replayed: true };
      const number = dto.supplierInvoiceNumber;
      const same = number && bills.find((b) => b.number === number);
      if (same) {
        throw new ConflictException({
          code: "DUPLICATE_VENDOR_BILL",
          duplicate: { billId: same.id, matchedBy: "number", resumable: same.status === "DRAFT" },
        });
      }
      const bill = { id: `bill${bills.length + 1}`, status: "DRAFT", key, number };
      bills.push(bill);
      return bill;
    }),
    receive: jest.fn(async (id: string, ..._rest: unknown[]) => {
      const bill = bills.find((b) => b.id === id)!;
      if (bill.status === "RECEIVED") throw new ConflictException("Bill already received");
      bill.status = "RECEIVED";
      stock.push(id);
    }),
  };
  const service = new BatchImportService(prisma as any, vendorBills as any, {} as any);
  return { row, bills, stock, vendorBills, post: () => service.postBatch("b1", "u1") };
}

describe.each([
  ["without an invoice number", null],
  ["with an invoice number", "A-1"],
])("W-3087 one bill per row, %s", (_name, number) => {
  const oneBill = (w: ReturnType<typeof world>) => {
    expect(w.bills).toHaveLength(1);
    expect(w.stock).toEqual(["bill1"]);
    expect(w.row).toMatchObject({ status: "POSTED", vendorBillId: "bill1" });
  };

  it("posted twice", async () => {
    const w = world(number);
    await w.post();
    await w.post();
    oneBill(w);
  });

  it("a double tap, or two people at once", async () => {
    const w = world(number);
    await Promise.all([w.post(), w.post()]);
    oneBill(w);
  });

  it("posted again after the receive failed: the same bill, received without the moment", async () => {
    const w = world(number);
    w.vendorBills.receive.mockRejectedValueOnce(new Error("db down"));
    await expect(w.post()).rejects.toThrow("db down");
    await w.post();
    oneBill(w);
    expect(w.vendorBills.receive.mock.calls[1]).toHaveLength(3);
  });

  it("the first bill was deleted after the failure: a new one is made, not refused", async () => {
    const w = world(number);
    w.vendorBills.receive.mockRejectedValueOnce(new Error("db down"));
    await expect(w.post()).rejects.toThrow("db down");
    const [gone] = w.bills.splice(0, 1);
    await w.post();
    expect(w.row.status).toBe("POSTED");
    expect(w.vendorBills.create.mock.calls[1][2]).not.toBe(gone.key);
  });
});
