import { ConflictException, NotFoundException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { BatchImportService } from "../import/batch-import.service";
import { DuplicateMatchService } from "../import/duplicate-match.service";
import { VendorBillsService } from "../vendor-bills/vendor-bills.service";
import { createMockPrisma } from "./prisma-mock";

/** IdempotencyService in memory: the stored answers, and a lock held until the transaction ends. */
function keys() {
  const saved = new Map<string, unknown>();
  const tails = new Map<string, Promise<void>>();
  return {
    hashFor: (key: string) => key,
    check: async (key: string) => saved.get(key) ?? null,
    save: async (key: string, _t: unknown, _s: unknown, response: unknown) =>
      void saved.set(key, response),
    acquireLock: async (hash: string, tx: any) => {
      const before = tails.get(hash) ?? Promise.resolve();
      let release!: () => void;
      tails.set(hash, new Promise<void>((r) => (release = r)));
      tx.locks = [...tx.locks, release];
      await before;
    },
  };
}

/** A batch posted through the real `create`, over an in-memory bill table. */
export function batchWorld(
  invoiceNumber: string | null,
  secondRow = false,
  Service: typeof BatchImportService = BatchImportService,
) {
  const prisma = createMockPrisma();
  const row: Record<string, any> = {
    id: "i1",
    batchId: "b1",
    status: "CLEAN",
    supplierMatchId: null,
    invoiceNumber,
    total: "10.00",
    vendorBillId: null,
    extractedPayload: { items: [{ confidence: "high", reviewed: true, qty: 1, unitCost: 10 }] },
  };
  const rows = [row];
  if (secondRow)
    rows.push({ ...row, id: "i2", invoiceNumber: invoiceNumber && "B-2", total: "20.00" });
  const bills: any[] = [];
  const stock: string[] = [];
  let made = 0;
  const live = (where: any) =>
    bills.filter((b) => b.id === where.id && (!where.status || b.status !== where.status.not));
  prisma.tenantTransaction.mockImplementation(async (fn: any) => {
    const tx = Object.assign(Object.create(prisma), { locks: [] as Array<() => void> });
    try {
      return await fn(tx);
    } finally {
      tx.locks.forEach((release: () => void) => release());
    }
  });
  for (const db of [prisma, prisma.forTenant()] as any[]) {
    db.invoiceScan = { findFirst: jest.fn().mockResolvedValue(null) };
  }
  prisma.importBatch.findFirst.mockResolvedValue({ id: "b1" });
  prisma.importQueueItem.findMany.mockImplementation(async () =>
    rows.filter((r) => r.status === "CLEAN").map((r) => ({ ...r })),
  );
  prisma.importQueueItem.update.mockImplementation(async ({ where, data }: any) => ({
    ...Object.assign(
      rows.find((r) => r.id === where.id)!,
      data,
    ),
  }));
  prisma.importQueueItem.updateMany.mockImplementation(async ({ where, data }: any) => {
    const hits = rows.filter((r) => r.id === where.id && r.status === where.status);
    hits.forEach((r) => Object.assign(r, data));
    return { count: hits.length };
  });
  prisma.vendorBill.findFirst.mockImplementation(async ({ where }: any) =>
    where.id ? (live(where)[0] ?? null) : null,
  );
  prisma.vendorBill.findUnique.mockImplementation(
    async ({ where }: any) => bills.find((b) => b.id === where.id) ?? null,
  );
  prisma.vendorBill.count.mockImplementation(async ({ where }: any) => live(where).length);
  prisma.vendorBill.findMany.mockImplementation(async ({ where }: any) =>
    bills.filter((b) => {
      if (where.id?.in) return where.id.in.includes(b.id);
      if (b.status === "VOID") return false;
      if (where.supplierInvoiceNumber)
        return b.supplierInvoiceNumber === where.supplierInvoiceNumber;
      const { gte, lte } = where.billDate ?? {};
      return !!gte && b.billDate >= gte && b.billDate <= lte;
    }),
  );
  prisma.vendorBill.create.mockImplementation(async ({ data }: any) => {
    const bill = { ...data, id: `bill${++made}`, totalPaid: 0 };
    bills.push(bill);
    return bill;
  });
  const dup = new DuplicateMatchService(prisma as any);
  const vendorBills = new VendorBillsService(
    prisma as any,
    {} as any,
    {} as any,
    dup,
    {} as any,
    {} as any,
    {} as any,
    keys() as any,
  );
  const create = jest.spyOn(vendorBills, "create");
  const receive = jest.spyOn(vendorBills, "receive").mockImplementation(async (id: string) => {
    const bill = bills.find((b) => b.id === id);
    if (!bill) throw new NotFoundException("Bill not found");
    if (bill.status === "VOID")
      throw new ConflictException({
        code: API_ERROR_CODES.BILL_VOID,
        message: "This bill is void.",
      });
    if (bill.receivedDate)
      throw new ConflictException({
        code: API_ERROR_CODES.VENDOR_BILL_ALREADY_RECEIVED,
        message: "Bill already received",
      });
    bill.status = "RECEIVED";
    bill.receivedDate = new Date();
    stock.push(id);
    return bill;
  });
  const service = new Service(prisma as any, vendorBills, dup);
  return {
    prisma,
    dup,
    row,
    rows,
    bills,
    stock,
    vendorBills,
    create,
    receive,
    post: () => service.postBatch("b1", "u1"),
    byHand: (id: string) => vendorBills.receive(id),
    /** The bill is created but the row never records it. */
    async loseTheAnswer() {
      prisma.importQueueItem.update.mockRejectedValueOnce(new Error("answer lost"));
      await expect(service.postBatch("b1", "u1")).resolves.toMatchObject({ failed: 1 });
      expect(row.vendorBillId).toBeNull();
    },
    /** As a void reverses the stock, then optionally the voided bill is deleted. */
    remove(id: string, how: "voided" | "deleted") {
      const at = stock.indexOf(id);
      if (at >= 0) stock.splice(at, 1);
      const bill = bills.find((b) => b.id === id);
      if (how === "voided") bill.status = "VOID";
      else bills.splice(bills.indexOf(bill), 1);
    },
  };
}
